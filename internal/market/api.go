package market

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"
)

// The local API serves the UI. It listens on loopback, checks the Host header (against DNS
// rebinding) and requires a per-run token on every /api call (against other web pages).

func (n *Node) apiMux(index func(token string) []byte, static http.Handler) http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /{$}", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Header().Set("Content-Security-Policy", "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; frame-ancestors 'none'")
		w.Header().Set("Cache-Control", "no-store")
		w.Write(index(n.token))
	})
	mux.Handle("GET /static/", static)
	mux.HandleFunc("GET /photos/{hash}", func(w http.ResponseWriter, r *http.Request) {
		h := r.PathValue("hash")
		if !hex64.MatchString(h) {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Cache-Control", "max-age=31536000, immutable")
		http.ServeFile(w, r, filepath.Join(n.photos, h))
	})

	api := http.NewServeMux()
	api.HandleFunc("GET /api/shop/address/{id}", n.readAddress)
	api.HandleFunc("GET /api/board", n.boardAdmin)
	api.HandleFunc("POST /api/board", n.boardAdmin)
	api.HandleFunc("GET /api/sol/orders", n.solOrders)
	api.HandleFunc("POST /api/sol/orders", n.solOrders)
	api.HandleFunc("GET /api/sol", n.solStatus)
	api.HandleFunc("GET /api/sol/people", n.solMessages)
	api.HandleFunc("GET /api/sol/events/{person}", n.solEvents)
	api.HandleFunc("GET /api/sol/chat/{person}", n.solMessages)
	api.HandleFunc("POST /api/sol/chat/{person}", n.solMessages)
	api.HandleFunc("POST /api/sol", n.solSync)
	api.HandleFunc("GET /api/shop", n.ownerShop)
	api.HandleFunc("POST /api/shop", n.ownerShop)
	api.HandleFunc("GET /api/state", n.apiState)
	api.HandleFunc("GET /api/listings", n.apiListings)
	api.HandleFunc("GET /api/listings/{author}/{id}", n.apiListing)
	api.HandleFunc("POST /api/listings", n.apiCreateListing)
	api.HandleFunc("PUT /api/listings/{author}/{id}", n.apiEditListing)
	api.HandleFunc("POST /api/listings/{author}/{id}/status", n.apiListingStatus)
	api.HandleFunc("DELETE /api/listings/{author}/{id}", n.apiDeleteListing)
	api.HandleFunc("POST /api/photos", n.apiPhoto)
	api.HandleFunc("POST /api/favorites/{author}/{id}", n.apiFavorite(true))
	api.HandleFunc("DELETE /api/favorites/{author}/{id}", n.apiFavorite(false))
	api.HandleFunc("PUT /api/profile", n.apiProfile)
	api.HandleFunc("GET /api/sellers/{pub}", n.apiSeller)
	api.HandleFunc("GET /api/blocks", n.apiBlocks)
	api.HandleFunc("POST /api/blocks", n.apiBlock)
	api.HandleFunc("DELETE /api/blocks/{pub}", n.apiUnblock)
	api.HandleFunc("GET /api/peers", n.apiPeers)
	api.HandleFunc("POST /api/peers", n.apiAddPeer)
	api.HandleFunc("DELETE /api/peers", n.apiRemovePeer)
	api.HandleFunc("POST /api/sync", n.apiSync)
	api.HandleFunc("PUT /api/settings", n.apiSettings)
	api.HandleFunc("GET /api/settings/payments", n.apiPaySettings)
	api.HandleFunc("PUT /api/settings/payments/{cur}", n.apiPutPaySettings)
	api.HandleFunc("GET /api/threads", n.apiThreads)
	api.HandleFunc("POST /api/threads", n.apiStartThread)
	api.HandleFunc("GET /api/threads/{key}", n.apiThread)
	api.HandleFunc("POST /api/threads/{key}/{action}", n.apiThreadAction)
	api.HandleFunc("POST /api/threads/{key}/pay/{pid}/{action}", n.apiPayAction)

	mux.Handle("/api/", http.MaxBytesHandler(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-FM-Token") != n.token {
			writeErr(w, 403, errors.New("missing or wrong token: reload the page"))
			return
		}
		api.ServeHTTP(w, r)
	}), 8<<20))

	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		host, _, err := net.SplitHostPort(r.Host)
		if err != nil {
			host = r.Host
		}
		if host != "localhost" && host != "127.0.0.1" && host != "::1" && host != "[::1]" {
			http.Error(w, "local access only", 403)
			return
		}
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Referrer-Policy", "no-referrer")
		mux.ServeHTTP(w, r)
	})
}

func readJSON(r *http.Request, v any) error {
	dec := json.NewDecoder(r.Body)
	dec.DisallowUnknownFields()
	if err := dec.Decode(v); err != nil {
		return fmt.Errorf("bad request: %w", err)
	}
	return nil
}

func statusFor(err error) int {
	switch {
	case errors.Is(err, errNotFound):
		return 404
	case errors.Is(err, ErrNotOwner), errors.Is(err, ErrBlocked):
		return 403
	case errors.Is(err, ErrTombstoned):
		return 410
	}
	return 400
}

func (n *Node) apiState(w http.ResponseWriter, r *http.Request) {
	out := map[string]any{}
	n.store.View(func(st *State) {
		unread, outbox := 0, len(st.Outbox)
		for _, t := range st.Threads {
			unread += t.Unread
		}
		out["pub"] = n.id.Pub()
		out["short"] = Short(n.id.Pub())
		out["profile"] = st.profile(n.id.Pub())
		out["invite"] = n.Invite()
		out["settings"] = map[string]bool{"discoverable": st.Settings.Discoverable, "find_peers": st.Settings.FindPeers}
		out["unread"] = unread
		out["outbox"] = outbox
		out["peers"] = len(st.Peers)
		out["categories"] = Categories
		out["conditions"] = Conditions
		var curs []*CurrencyInfo
		enabled := map[string]bool{}
		for _, c := range CurrencyOrder {
			curs = append(curs, Currencies[c])
			if cfg := st.Settings.Pay[c]; cfg != nil && cfg.Enabled {
				enabled[c] = true
			}
		}
		out["currencies"] = curs
		out["enabled"] = enabled
	})
	writeJSON(w, 200, out)
}

func (n *Node) apiListings(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	text, cat, cond, acc, seller := q.Get("q"), q.Get("category"), q.Get("condition"), q.Get("accepts"), q.Get("seller")
	status := q.Get("status")
	mine, fav := q.Get("mine") == "1", q.Get("fav") == "1"
	minP, _ := strconv.ParseFloat(q.Get("min"), 64)
	maxP, _ := strconv.ParseFloat(q.Get("max"), 64)
	var out []*ListingView
	n.store.View(func(st *State) {
		out = n.listingViews(st, func(v *ListingView) bool {
			if mine != v.Mine && mine {
				return false
			}
			if !mine && v.Status == StatusArchived {
				return false
			}
			if fav && !v.Favorite {
				return false
			}
			if status == "" && !mine && !fav && v.Status == StatusSold {
				return false
			}
			if status != "" && status != "any" && v.Status != status {
				return false
			}
			if cat != "" && v.Category != cat || cond != "" && v.Condition != cond || seller != "" && v.Author != seller {
				return false
			}
			if acc != "" && !contains(v.Accepts, acc) {
				return false
			}
			price, _ := strconv.ParseFloat(v.Price, 64)
			if minP > 0 && price < minP || maxP > 0 && price > maxP {
				return false
			}
			return matchQuery(v, text)
		})
	})
	switch q.Get("sort") {
	case "price_asc", "price_desc":
		desc := q.Get("sort") == "price_desc"
		sort.SliceStable(out, func(i, j int) bool {
			a, _ := strconv.ParseFloat(out[i].Price, 64)
			b, _ := strconv.ParseFloat(out[j].Price, 64)
			if desc {
				return a > b
			}
			return a < b
		})
	}
	if out == nil {
		out = []*ListingView{}
	}
	writeJSON(w, 200, out)
}

func (n *Node) apiListing(w http.ResponseWriter, r *http.Request) {
	author, id := r.PathValue("author"), r.PathValue("id")
	var v *ListingView
	var prof *ProfileBody
	var threads []*Thread
	n.store.View(func(st *State) {
		vs := n.listingViews(st, func(x *ListingView) bool { return x.Author == author && x.ID == id })
		if len(vs) == 1 {
			v = vs[0]
		}
		prof = st.profile(author)
		for _, t := range st.Threads {
			if t.Seller == author && t.Listing == id {
				threads = append(threads, t)
			}
		}
	})
	if v == nil {
		writeErr(w, 404, errors.New("this listing is gone or was withdrawn"))
		return
	}
	var tk []map[string]string
	for _, t := range threads {
		tk = append(tk, map[string]string{"key": t.Key, "buyer": t.Buyer, "reservation": t.Reservation})
	}
	writeJSON(w, 200, map[string]any{"listing": v, "seller": prof, "threads": tk})
}

type listingInput struct {
	Mode     string `json:"mode,omitempty"`
	Stock    int    `json:"stock,omitempty"`
	Expected int    `json:"expected,omitempty"`
	Terms    string `json:"terms,omitempty"`
	Variant  string `json:"variant,omitempty"`

	Title       string   `json:"title"`
	Description string   `json:"description"`
	Category    string   `json:"category"`
	Condition   string   `json:"condition"`
	Price       string   `json:"price"`
	PriceUnit   string   `json:"price_unit"`
	Area        string   `json:"area"`
	Photos      []string `json:"photos"`
	Accepts     []string `json:"accepts"`
}

func (in *listingInput) apply(b *ListingBody) {
	b.Mode, b.Stock, b.Expected, b.Terms, b.Variant = in.Mode, in.Stock, in.Expected, strings.TrimSpace(in.Terms), strings.TrimSpace(in.Variant)
	b.Title, b.Description, b.Category, b.Condition = strings.TrimSpace(in.Title), strings.TrimSpace(in.Description), in.Category, in.Condition
	b.Price, b.PriceUnit, b.Area = strings.TrimSpace(in.Price), strings.ToUpper(strings.TrimSpace(in.PriceUnit)), strings.TrimSpace(in.Area)
	b.Photos, b.Accepts = in.Photos, in.Accepts
}

func (n *Node) apiCreateListing(w http.ResponseWriter, r *http.Request) {
	var in listingInput
	if err := readJSON(r, &in); err != nil {
		writeErr(w, 400, err)
		return
	}
	o, err := n.saveOwnListing("", func(o *OwnListing) error { in.apply(&o.Body); return nil })
	if err != nil {
		writeErr(w, statusFor(err), err)
		return
	}
	writeJSON(w, 200, map[string]any{"author": n.id.Pub(), "id": o.ID, "rev": o.Rev})
}

func (n *Node) ownCheck(w http.ResponseWriter, r *http.Request) (string, bool) {
	if r.PathValue("author") != n.id.Pub() {
		writeErr(w, 403, ErrNotOwner)
		return "", false
	}
	return r.PathValue("id"), true
}

func (n *Node) apiEditListing(w http.ResponseWriter, r *http.Request) {
	id, ok := n.ownCheck(w, r)
	if !ok {
		return
	}
	var in listingInput
	if err := readJSON(r, &in); err != nil {
		writeErr(w, 400, err)
		return
	}
	o, err := n.saveOwnListing(id, func(o *OwnListing) error { in.apply(&o.Body); return nil })
	if err != nil {
		writeErr(w, statusFor(err), err)
		return
	}
	writeJSON(w, 200, map[string]any{"id": o.ID, "rev": o.Rev})
}

func (n *Node) apiListingStatus(w http.ResponseWriter, r *http.Request) {
	id, ok := n.ownCheck(w, r)
	if !ok {
		return
	}
	var in struct {
		Status string `json:"status"`
	}
	if err := readJSON(r, &in); err != nil {
		writeErr(w, 400, err)
		return
	}
	if in.Status != StatusAvailable && in.Status != StatusArchived && in.Status != StatusSold {
		writeErr(w, 400, errors.New("status must be available, archived or sold"))
		return
	}
	var reservedThread string
	o, err := n.saveOwnListing(id, func(o *OwnListing) error {
		if o.Reserved != "" && in.Status != StatusSold {
			return errors.New("this item is reserved: cancel the reservation in its conversation first")
		}
		reservedThread = o.Reserved
		o.Body.Status = in.Status
		return nil
	})
	if err != nil {
		writeErr(w, statusFor(err), err)
		return
	}
	if reservedThread != "" && in.Status == StatusSold {
		n.threadAction(reservedThread, "sold", nil)
	}
	writeJSON(w, 200, map[string]any{"id": o.ID, "rev": o.Rev, "status": o.Body.Status})
}

func (n *Node) apiDeleteListing(w http.ResponseWriter, r *http.Request) {
	id, ok := n.ownCheck(w, r)
	if !ok {
		return
	}
	if err := n.deleteOwnListing(id); err != nil {
		writeErr(w, statusFor(err), err)
		return
	}
	writeJSON(w, 200, map[string]bool{"ok": true})
}

func (n *Node) apiPhoto(w http.ResponseWriter, r *http.Request) {
	f, _, err := r.FormFile("photo")
	if err != nil {
		writeErr(w, 400, errors.New("no photo"))
		return
	}
	defer f.Close()
	b, err := io.ReadAll(io.LimitReader(f, maxPhotoBytes+1))
	if err != nil {
		writeErr(w, 400, err)
		return
	}
	h, err := n.SavePhoto(b)
	if err != nil {
		writeErr(w, 400, err)
		return
	}
	writeJSON(w, 200, map[string]string{"hash": h})
}

func (n *Node) apiFavorite(on bool) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		key := KindListing + "/" + r.PathValue("author") + "/" + r.PathValue("id")
		err := n.store.Do(func(st *State) (bool, error) {
			if on {
				if _, ok := st.Docs[key]; !ok {
					return false, errNotFound
				}
				st.Favorites[key] = n.now()
			} else {
				delete(st.Favorites, key)
			}
			return true, nil
		})
		if err != nil {
			writeErr(w, statusFor(err), err)
			return
		}
		writeJSON(w, 200, map[string]bool{"favorite": on})
	}
}

func (n *Node) apiProfile(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Name string `json:"name"`
		Bio  string `json:"bio"`
		Area string `json:"area"`
	}
	if err := readJSON(r, &in); err != nil {
		writeErr(w, 400, err)
		return
	}
	err := n.updateProfile(func(p *ProfileBody) {
		p.Name, p.Bio, p.Area = strings.TrimSpace(in.Name), strings.TrimSpace(in.Bio), strings.TrimSpace(in.Area)
	})
	if err != nil {
		writeErr(w, 400, err)
		return
	}
	writeJSON(w, 200, map[string]bool{"ok": true})
}

func (n *Node) apiSeller(w http.ResponseWriter, r *http.Request) {
	pub := r.PathValue("pub")
	var out map[string]any
	n.store.View(func(st *State) {
		p := st.profile(pub)
		if p == nil {
			return
		}
		_, blocked := st.Blocked[pub]
		ls := n.listingViews(st, func(v *ListingView) bool { return v.Author == pub && v.Status != StatusArchived })
		out = map[string]any{"pub": pub, "short": Short(pub), "name": p.Name, "bio": p.Bio, "area": p.Area, "blocked": blocked, "listings": ls, "me": pub == n.id.Pub()}
	})
	if out == nil {
		writeErr(w, 404, errors.New("unknown seller"))
		return
	}
	writeJSON(w, 200, out)
}

func (n *Node) apiBlocks(w http.ResponseWriter, r *http.Request) {
	var out []*Block
	n.store.View(func(st *State) {
		for _, b := range st.Blocked {
			out = append(out, b)
		}
	})
	sort.Slice(out, func(i, j int) bool { return out[i].Time > out[j].Time })
	if out == nil {
		out = []*Block{}
	}
	writeJSON(w, 200, out)
}

// Block hides a seller everywhere: their listings and profile are dropped and not relayed,
// their messages are refused, and they are disconnected.
func (n *Node) apiBlock(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Pub    string `json:"pub"`
		Reason string `json:"reason"`
	}
	if err := readJSON(r, &in); err != nil {
		writeErr(w, 400, err)
		return
	}
	err := n.Block(in.Pub, in.Reason)
	if err != nil {
		writeErr(w, 400, err)
		return
	}
	writeJSON(w, 200, map[string]bool{"ok": true})
}

func (n *Node) Block(pub, reason string) error {
	if !hex64.MatchString(pub) || pub == n.id.Pub() {
		return errors.New("bad seller key")
	}
	if !textOK(reason, 200, false) {
		return errors.New("reason too long")
	}
	return n.store.Do(func(st *State) (bool, error) {
		name := ""
		if p := st.profile(pub); p != nil {
			name = p.Name
		}
		st.Blocked[pub] = &Block{Pub: pub, Name: name, Reason: reason, Time: n.now()}
		for k, sd := range st.Docs {
			if sd.Doc.Author == pub {
				delete(st.Docs, k)
				delete(st.Favorites, k)
			}
		}
		for ep, p := range st.Peers {
			if p.Pub == pub {
				delete(st.Peers, ep)
			}
		}
		keep := st.Outbox[:0]
		for _, it := range st.Outbox {
			if it.To != pub {
				keep = append(keep, it)
			}
		}
		st.Outbox = keep
		n.gcPhotos(st)
		return true, nil
	})
}

func (n *Node) apiUnblock(w http.ResponseWriter, r *http.Request) {
	pub := r.PathValue("pub")
	n.store.Do(func(st *State) (bool, error) {
		delete(st.Blocked, pub)
		for _, p := range st.Peers {
			p.Cursor = 0 // pull again so the seller's listings come back
		}
		return true, nil
	})
	n.wake()
	writeJSON(w, 200, map[string]bool{"ok": true})
}

func (n *Node) apiPeers(w http.ResponseWriter, r *http.Request) {
	var out []map[string]any
	n.store.View(func(st *State) {
		for _, p := range st.Peers {
			name := ""
			if prof := st.profile(p.Pub); prof != nil {
				name = prof.Name
			}
			out = append(out, map[string]any{"endpoint": p.Endpoint, "pub": p.Pub, "short": Short(p.Pub), "name": name, "source": p.Source,
				"last_ok": p.LastOK, "last_err": p.LastErr, "discoverable": p.Discoverable})
		}
	})
	sort.Slice(out, func(i, j int) bool { return out[i]["endpoint"].(string) < out[j]["endpoint"].(string) })
	if out == nil {
		out = []map[string]any{}
	}
	writeJSON(w, 200, out)
}

func (n *Node) apiAddPeer(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Invite string `json:"invite"`
	}
	if err := readJSON(r, &in); err != nil {
		writeErr(w, 400, err)
		return
	}
	if err := n.AddPeer(in.Invite); err != nil {
		writeErr(w, 400, err)
		return
	}
	writeJSON(w, 200, map[string]bool{"ok": true})
}

func (n *Node) apiRemovePeer(w http.ResponseWriter, r *http.Request) {
	ep := r.URL.Query().Get("endpoint")
	n.store.Do(func(st *State) (bool, error) {
		delete(st.Peers, ep)
		return true, nil
	})
	writeJSON(w, 200, map[string]bool{"ok": true})
}

func (n *Node) apiSync(w http.ResponseWriter, r *http.Request) {
	n.deliverOutbox()
	n.syncAll()
	n.deliverOutbox()
	writeJSON(w, 200, map[string]bool{"ok": true})
}

func (n *Node) apiSettings(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Discoverable *bool `json:"discoverable"`
		FindPeers    *bool `json:"find_peers"`
	}
	if err := readJSON(r, &in); err != nil {
		writeErr(w, 400, err)
		return
	}
	n.store.Do(func(st *State) (bool, error) {
		if in.Discoverable != nil {
			st.Settings.Discoverable = *in.Discoverable
		}
		if in.FindPeers != nil {
			st.Settings.FindPeers = *in.FindPeers
		}
		return true, nil
	})
	n.updateProfile(func(p *ProfileBody) {}) // republish with the new discoverable flag
	writeJSON(w, 200, map[string]bool{"ok": true})
}

func redact(c *PayConfig) *PayConfig {
	if c == nil {
		return &PayConfig{MinConf: 1, Verifier: Verifier{Kind: "none"}}
	}
	cp := *c
	if cp.Verifier.Password != "" {
		cp.Verifier.Password = "********"
	}
	return &cp
}

func (n *Node) apiPaySettings(w http.ResponseWriter, r *http.Request) {
	out := map[string]any{}
	n.store.View(func(st *State) {
		for _, c := range CurrencyOrder {
			out[c] = map[string]any{"info": Currencies[c], "config": redact(st.Settings.Pay[c])}
		}
	})
	writeJSON(w, 200, out)
}

func (n *Node) apiPutPaySettings(w http.ResponseWriter, r *http.Request) {
	cur := r.PathValue("cur")
	if Currencies[cur] == nil {
		writeErr(w, 404, errors.New("unknown currency"))
		return
	}
	var in PayConfig
	if err := readJSON(r, &in); err != nil {
		writeErr(w, 400, err)
		return
	}
	in.Address = strings.TrimSpace(in.Address)
	if err := n.SetPayConfig(cur, in); err != nil {
		writeErr(w, 400, err)
		return
	}
	writeJSON(w, 200, map[string]bool{"ok": true})
}

// SetPayConfig stores a currency's settings. Enabling requires a valid test-network address.
func (n *Node) SetPayConfig(cur string, in PayConfig) error {
	if in.Enabled {
		if err := ValidateAddress(cur, in.Network, in.Address); err != nil {
			return err
		}
	} else if in.Network != "" && !contains(Currencies[cur].Networks, in.Network) {
		return errors.New("that network is not allowed in this build")
	}
	if in.MinConf < 0 || in.MinConf > 100 {
		return errors.New("confirmations must be between 0 and 100")
	}
	switch in.Verifier.Kind {
	case "", "none":
		in.Verifier = Verifier{Kind: "none"}
	case "bitcoind":
		if cur != "btc" {
			return errors.New("bitcoind checks only Bitcoin")
		}
	case "monero-wallet-rpc":
		if cur != "xmr" {
			return errors.New("monero-wallet-rpc checks only Monero")
		}
	default:
		return errors.New("unknown wallet check")
	}
	if u := in.Verifier.URL; u != "" && !localRPC(u) {
		return errors.New("wallet checks talk to your own machine only (http://127.0.0.1:…)")
	}
	return n.store.Do(func(st *State) (bool, error) {
		if old := st.Settings.Pay[cur]; old != nil && in.Verifier.Password == "********" {
			in.Verifier.Password = old.Verifier.Password
		}
		if !in.Enabled {
			for _, o := range st.Own {
				if contains(o.Body.Accepts, cur) && o.Body.Status != StatusArchived {
					return false, fmt.Errorf("listing %q accepts %s; remove it there first", o.Body.Title, Currencies[cur].Name)
				}
			}
		}
		st.Settings.Pay[cur] = &in
		return true, nil
	})
}

// ---- conversations ----

type threadView struct {
	*Thread
	Role      string     `json:"role"`
	Other     string     `json:"other"`
	OtherName string     `json:"other_name"`
	ListingOK bool       `json:"listing_ok"`
	Status    string     `json:"listing_status"`
	Accepts   []string   `json:"accepts"`
	Price     string     `json:"price"`
	PriceUnit string     `json:"price_unit"`
	PayList   []*payView `json:"pay_list"`
	Pending   int        `json:"pending"`
}

type payView struct {
	*Payment
	URI        string `json:"uri"`
	AmountText string `json:"amount_text"`
	Ticker     string `json:"ticker"`
	CanCheck   bool   `json:"can_check"`
}

func (n *Node) viewThread(st *State, t *Thread) *threadView {
	v := &threadView{Thread: t, Role: "buyer", Other: t.Seller}
	if t.Seller == n.id.Pub() {
		v.Role, v.Other = "seller", t.Buyer
	}
	v.OtherName = Short(v.Other)
	if p := st.profile(v.Other); p != nil {
		v.OtherName = p.Name
	}
	if _, b := n.listingFor(st, t); b != nil {
		v.ListingOK, v.Status, v.Accepts, v.Price, v.PriceUnit = true, b.Status, b.Accepts, b.Price, b.PriceUnit
	}
	for _, p := range t.Payments {
		if p.open() && p.Expires < n.now() {
			p.State = PayExpired
		}
		c := Currencies[p.Currency]
		cfg := st.Settings.Pay[p.Currency]
		v.PayList = append(v.PayList, &payView{Payment: p, URI: p.URI(), AmountText: FormatAmount(p.Amount, c.Decimals), Ticker: c.Ticker,
			CanCheck: v.Role == "seller" && cfg != nil && cfg.Verifier.Kind != "none" && cfg.Verifier.Kind != ""})
	}
	sort.Slice(v.PayList, func(i, j int) bool { return v.PayList[i].Created > v.PayList[j].Created })
	for _, it := range st.Outbox {
		if it.To == v.Other {
			v.Pending++
		}
	}
	return v
}

func (n *Node) listingFor(st *State, t *Thread) (*Doc, *ListingBody) {
	if t.Seller == n.id.Pub() {
		if o, ok := st.Own[t.Listing]; ok {
			d, _ := st.listing(t.Seller, t.Listing)
			return d, &o.Body
		}
		return nil, nil
	}
	return st.listing(t.Seller, t.Listing)
}

func (n *Node) apiThreads(w http.ResponseWriter, r *http.Request) {
	var out []*threadView
	n.store.View(func(st *State) {
		for _, t := range st.Threads {
			out = append(out, n.viewThread(st, t))
		}
	})
	sort.Slice(out, func(i, j int) bool { return out[i].Updated > out[j].Updated })
	if out == nil {
		out = []*threadView{}
	}
	writeJSON(w, 200, out)
}

func (n *Node) apiThread(w http.ResponseWriter, r *http.Request) {
	key := r.PathValue("key")
	var out *threadView
	n.store.Do(func(st *State) (bool, error) {
		t, ok := st.Threads[key]
		if !ok {
			return false, nil
		}
		changed := t.Unread > 0
		t.Unread = 0
		out = n.viewThread(st, t)
		return changed, nil
	})
	if out == nil {
		writeErr(w, 404, errNotFound)
		return
	}
	writeJSON(w, 200, out)
}

// apiStartThread is a buyer's first inquiry about a listing.
func (n *Node) apiStartThread(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Seller  string `json:"seller"`
		Listing string `json:"listing"`
		Text    string `json:"text"`
	}
	if err := readJSON(r, &in); err != nil {
		writeErr(w, 400, err)
		return
	}
	key, err := n.StartThread(in.Seller, in.Listing, in.Text)
	if err != nil {
		writeErr(w, statusFor(err), err)
		return
	}
	writeJSON(w, 200, map[string]string{"key": key})
}

func (n *Node) StartThread(seller, listing, text string) (string, error) {
	key := ThreadKey(seller, listing, n.id.Pub())
	err := n.store.Do(func(st *State) (bool, error) {
		if seller == n.id.Pub() {
			return false, errors.New("that is your own listing")
		}
		if _, b := st.Blocked[seller]; b {
			return false, ErrBlocked
		}
		_, b := st.listing(seller, listing)
		if b == nil || b.Status == StatusArchived || b.Status == StatusDeleted {
			return false, errors.New("this listing is gone or was withdrawn")
		}
		t, ok := st.Threads[key]
		if !ok {
			t = &Thread{Key: key, Seller: seller, Buyer: n.id.Pub(), Listing: listing, Title: b.Title, Reservation: "none", Payments: map[string]*Payment{}}
		}
		if err := n.send(t, &Message{Type: MsgText, Text: strings.TrimSpace(text), Title: b.Title}, st); err != nil {
			return false, err
		}
		st.Threads[key] = t
		return true, nil
	})
	return key, err
}

func (n *Node) apiThreadAction(w http.ResponseWriter, r *http.Request) {
	var in map[string]string
	if err := json.NewDecoder(r.Body).Decode(&in); err != nil && err != io.EOF {
		writeErr(w, 400, err)
		return
	}
	res, err := n.threadAction(r.PathValue("key"), r.PathValue("action"), in)
	if err != nil {
		writeErr(w, statusFor(err), err)
		return
	}
	writeJSON(w, 200, res)
}

// threadAction runs a buyer or seller action on a conversation. Seller actions that change
// the item (reserve, cancel, sold) also republish the signed listing.
func (n *Node) threadAction(key, action string, in map[string]string) (map[string]any, error) {
	res := map[string]any{"ok": true}
	var republish string // new listing status to publish
	var listingID string
	err := n.store.Do(func(st *State) (bool, error) {
		t, ok := st.Threads[key]
		if !ok {
			return false, errNotFound
		}
		seller := t.Seller == n.id.Pub()
		listingID = t.Listing
		var own *OwnListing
		if seller {
			own = st.Own[t.Listing]
		}
		m := &Message{}
		switch action {
		case "message":
			m.Type, m.Text = MsgText, strings.TrimSpace(in["text"])
		case "meetup":
			m.Type, m.Text = MsgMeetup, strings.TrimSpace(in["text"])
		case "reserve":
			if seller {
				if own == nil {
					return false, errors.New("this listing no longer exists")
				}
				if own.Body.Mode != "" || st.held(own.ID) {
					return false, errors.New("use shop orders for this item")
				}
				if own.Reserved != "" && own.Reserved != key {
					return false, errors.New("already reserved for another buyer; cancel that first")
				}
				if own.Body.Status != StatusAvailable {
					return false, fmt.Errorf("the listing is %s", own.Body.Status)
				}
				m.Type, republish = MsgReserve, StatusReserved
			} else {
				m.Type = MsgReserveRequest
			}
		case "cancel":
			m.Type = MsgCancel
			if seller && own != nil && own.Reserved == key {
				republish = StatusAvailable
			}
		case "sold":
			if !seller {
				return false, errors.New("only the seller marks sold")
			}
			m.Type = MsgSold
			if own != nil {
				republish = StatusSold
			}
		case "pay":
			if !seller {
				return false, errors.New("only the seller requests payment")
			}
			cur := in["currency"]
			if own == nil || !contains(own.Body.Accepts, cur) {
				return false, errors.New("this listing does not accept that currency")
			}
			c := Currencies[cur]
			base, err := ParseAmount(in["amount"], c.Decimals)
			if err != nil {
				return false, err
			}
			if base%pow10(c.Decimals-c.TagDecimals+4) != 0 {
				// the last digits are kept free for the tag that identifies this payment
				return false, fmt.Errorf("use at most %d decimals; the last digits identify this payment", c.TagDecimals-4)
			}
			ttl := 24 * time.Hour
			if h, err := strconv.Atoi(in["hours"]); err == nil && h > 0 && h <= 24*14 {
				ttl = time.Duration(h) * time.Hour
			}
			p, err := NewPayment(cur, st.Settings.Pay[cur], base, "Freeman Market: "+t.Title, ttl)
			if err != nil {
				return false, err
			}
			m.Type, m.Pay = MsgPayRequest, p
			res["pay_id"] = p.ID
		default:
			return false, errNotFound
		}
		if err := n.send(t, m, st); err != nil {
			return false, err
		}
		if republish != "" {
			switch republish {
			case StatusReserved:
				own.Reserved = key
			case StatusAvailable, StatusSold:
				own.Reserved = ""
			}
		}
		return true, nil
	})
	if err != nil {
		return nil, err
	}
	if republish != "" {
		if _, err := n.saveOwnListing(listingID, func(o *OwnListing) error { o.Body.Status = republish; return nil }); err != nil {
			return nil, err
		}
	}
	if pid, ok := res["pay_id"].(string); ok {
		n.snapshotPayment(key, pid) // record what the wallet already holds, so old payments never count
	}
	return res, nil
}

func (n *Node) snapshotPayment(key, pid string) {
	var v Verifier
	var p Payment
	ok := false
	n.store.View(func(st *State) {
		if t := st.Threads[key]; t != nil && t.Payments[pid] != nil {
			p, ok = *t.Payments[pid], true
			if cfg := st.Settings.Pay[p.Currency]; cfg != nil {
				v = cfg.Verifier
			}
		}
	})
	if !ok || v.Kind == "" || v.Kind == "none" {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()
	ms, tip, err := findMatches(ctx, v, &p)
	n.store.Do(func(st *State) (bool, error) {
		t := st.Threads[key]
		if t == nil || t.Payments[pid] == nil {
			return false, nil
		}
		pp := t.Payments[pid]
		if err != nil {
			pp.CheckErr = err.Error()
			return true, nil
		}
		for _, m := range ms {
			pp.Exclude = append(pp.Exclude, m.ID)
		}
		if tip > 0 {
			pp.StartHeight = tip + 1
		}
		return true, nil
	})
}

func (n *Node) apiPayAction(w http.ResponseWriter, r *http.Request) {
	var in map[string]string
	if err := json.NewDecoder(r.Body).Decode(&in); err != nil && err != io.EOF {
		writeErr(w, 400, err)
		return
	}
	res, err := n.payAction(r.PathValue("key"), r.PathValue("pid"), r.PathValue("action"), in)
	if err != nil {
		writeErr(w, statusFor(err), err)
		return
	}
	writeJSON(w, 200, res)
}

func (n *Node) payAction(key, pid, action string, in map[string]string) (map[string]any, error) {
	if action == "check" {
		return n.CheckPayment(key, pid)
	}
	err := n.store.Do(func(st *State) (bool, error) {
		t, ok := st.Threads[key]
		if !ok || t.Payments[pid] == nil {
			return false, errNotFound
		}
		m := &Message{PayID: pid}
		switch action {
		case "sent": // buyer: "I sent it" (optionally with a transaction id). Not proof.
			m.Type, m.TxID = MsgPaySent, strings.TrimSpace(in["txid"])
		case "received": // seller confirms by hand that the money arrived
			m.Type, m.State = MsgPayUpdate, PayReceived
		case "cancel":
			m.Type = MsgPayCancel
		default:
			return false, errNotFound
		}
		return true, n.send(t, m, st)
	})
	if err != nil {
		return nil, err
	}
	return map[string]any{"ok": true}, nil
}

// CheckPayment asks the seller's own wallet whether the request was paid.
func (n *Node) CheckPayment(key, pid string) (map[string]any, error) {
	var p Payment
	var cfg PayConfig
	err := errNotFound
	n.store.View(func(st *State) {
		t := st.Threads[key]
		if t == nil || t.Payments[pid] == nil || t.Seller != n.id.Pub() {
			return
		}
		p = *t.Payments[pid]
		if c := st.Settings.Pay[p.Currency]; c != nil {
			cfg, err = *c, nil
		} else {
			err = errNoVerifier
		}
	})
	if err != nil {
		return nil, err
	}
	if !p.open() {
		return map[string]any{"state": p.State}, nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()
	ms, _, ferr := findMatches(ctx, cfg.Verifier, &p)
	excluded := map[string]bool{}
	for _, x := range p.Exclude {
		excluded[x] = true
	}
	var best *match
	for i := range ms {
		if !excluded[ms[i].ID] && (best == nil || ms[i].Confs > best.Confs) {
			best = &ms[i]
		}
	}
	state := ""
	if best != nil {
		state = PaySeen
		if best.Confs >= max(cfg.MinConf, 1) {
			state = PayConfirmed
		}
	}
	res := map[string]any{"state": p.State, "found": best != nil}
	err = n.store.Do(func(st *State) (bool, error) {
		t := st.Threads[key]
		pp := t.Payments[pid]
		pp.LastCheck = n.now()
		pp.CheckErr = ""
		if ferr != nil {
			pp.CheckErr = ferr.Error()
			res["error"] = ferr.Error()
			return true, nil
		}
		if state == "" || (state == pp.State && best.Confs == pp.Confs) {
			return true, nil
		}
		if state == PaySeen && pp.State == PaySeen {
			return true, nil
		}
		txid, _, _ := strings.Cut(best.ID, ":")
		m := &Message{Type: MsgPayUpdate, PayID: pid, State: state, Confs: best.Confs, TxID: txid}
		if err := n.send(t, m, st); err != nil {
			return true, err
		}
		res["state"] = state
		res["confs"] = best.Confs
		return true, nil
	})
	return res, err
}

func (n *Node) autoCheckPayments() {
	type job struct{ key, pid string }
	var jobs []job
	n.store.View(func(st *State) {
		for k, t := range st.Threads {
			if t.Seller != n.id.Pub() {
				continue
			}
			for id, p := range t.Payments {
				cfg := st.Settings.Pay[p.Currency]
				if p.open() && p.Expires > n.now() && cfg != nil && cfg.Verifier.Kind != "none" && cfg.Verifier.Kind != "" {
					jobs = append(jobs, job{k, id})
				}
			}
		}
	})
	for _, j := range jobs {
		n.CheckPayment(j.key, j.pid)
	}
}
