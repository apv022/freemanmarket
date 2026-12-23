package market

import (
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"path/filepath"
	"reflect"
	"sort"
	"strings"
	"time"
)

// Order is private to this host. The ID is a hash of a browser-generated
// capability, never a credential that can be used to read the order.
type Order struct {
	LastCommand                                            string `json:",omitempty"`
	ID, Item, State                                        string
	Quantity, Stars                                        int
	Tracking, Before, Proposal                             string
	ProposedBySeller, Inspected                            bool
	ReturnClaim, Returned, RefundClaim, RefundAcknowledged bool
	Delivery                                               []byte `json:"delivery,omitempty"`

	Version, Revision uint64
	Offer             ListingBody
	Chat              []Note
	Invoice           *Invoice
	Updated           int64
}
type Note struct {
	Seller bool
	Text   string
}
type Invoice struct {
	Observed                          bool
	Currency, Address, Amount, Status string
	Depth                             int
	Due, Checked                      int64
}
type change struct {
	Quantity, Stars                          int
	ID, Item, Action, Text, Currency, Amount string
	Version, Revision                        uint64
}

func (n *Node) shopMux(static http.Handler) http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /{$}", func(w http.ResponseWriter, r *http.Request) { r.URL.Path = "/static/shop.html"; static.ServeHTTP(w, r) })
	for _, f := range []string{"shop.css", "shop.js", "shell.js", "style.css", "favicon.svg"} {
		mux.Handle("GET /static/"+f, static)
	}
	mux.HandleFunc("GET /board", n.boardPublic)
	mux.HandleFunc("POST /report", n.report)
	mux.HandleFunc("GET /catalog", func(w http.ResponseWriter, r *http.Request) {
		n.store.View(func(s *State) {
			var items []*OwnListing
			for _, o := range s.Own {
				if o.Body.Status == StatusAvailable {
					items = append(items, o)
				}
			}
			sort.Slice(items, func(i, j int) bool { return items[i].Body.Created > items[j].Body.Created })
			count, points := 0, 0
			for _, x := range s.Orders {
				if x.Stars > 0 {
					count++
					points += x.Stars
				}
			}
			writeJSON(w, 200, map[string]any{"name": s.profile(n.Pub()).Name, "items": items, "reviews": count, "points": points})
		})
	})
	mux.HandleFunc("GET /photos/{hash}", func(w http.ResponseWriter, r *http.Request) {
		h := r.PathValue("hash")
		ok := false
		n.store.View(func(s *State) {
			for _, o := range s.Own {
				if o.Body.Status == StatusAvailable && contains(o.Body.Photos, h) {
					ok = true
					break
				}
			}
		})
		if !hex64.MatchString(h) || !ok {
			http.NotFound(w, r)
			return
		}
		http.ServeFile(w, r, filepath.Join(n.photos, h))
	})
	mux.HandleFunc("/order", func(w http.ResponseWriter, r *http.Request) {
		token, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
		if !ok || !hex64.MatchString(token) {
			writeErr(w, 403, errors.New("open this order in its original browser"))
			return
		}
		id := fmt.Sprintf("%x", sha256.Sum256([]byte(token)))
		if r.Method == "GET" {
			n.store.View(func(s *State) {
				if o := s.Orders[id]; o != nil {
					public := *o
					public.LastCommand = ""
					writeJSON(w, 200, public)
				} else {
					writeErr(w, 404, errNotFound)
				}
			})
			return
		}
		n.changeOrder(w, r, id)
	})
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Security-Policy", "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'")
		w.Header().Set("Referrer-Policy", "no-referrer")
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		mux.ServeHTTP(w, r)
	})
}

func (n *Node) ownerShop(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	if r.Method == "POST" {
		n.changeOrder(w, r, "")
		return
	}
	n.store.View(func(s *State) {
		var orders []*Order
		for _, o := range s.Orders {
			orders = append(orders, o)
		}
		sort.Slice(orders, func(i, j int) bool { return orders[i].Updated > orders[j].Updated })
		writeJSON(w, 200, map[string]any{"url": n.ShopURL, "orders": orders})
	})
}

func (n *Node) changeOrder(w http.ResponseWriter, r *http.Request, id string) {
	var c change
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 8192))
	dec.DisallowUnknownFields()
	if r.Method != "POST" || dec.Decode(&c) != nil || dec.Decode(&struct{}{}) != io.EOF || len(c.Amount) > 30 || !textOK(c.Text, 1000, false) {
		writeErr(w, 400, errors.New("check the form and keep messages under 1,000 characters"))
		return
	}
	owner := id == ""
	if owner {
		id = c.ID
	}
	c.Text = strings.TrimSpace(c.Text)
	// Never hold the store lock while consulting a wallet. Check the version
	// again at commit in case either person acted during the request.
	var checked *Invoice
	if owner && (c.Action == "end" || c.Action == "quote" || c.Action == "check" || c.Action == "handoff") {
		var prev *Invoice
		var cfg *PayConfig
		n.store.View(func(s *State) {
			if o := s.Orders[id]; o != nil && o.Version == c.Version && (o.State == "accepted" || o.State == "disputed" && (c.Action == "check" || c.Action == "end" && !o.RefundAcknowledged)) {
				prev = o.Invoice
				if prev != nil {
					c.Currency = prev.Currency
				}
				cfg = s.Settings.Pay[c.Currency]
			}
		})
		if c.Action == "quote" || prev != nil {
			var err error
			checked, err = n.observe(r, c, prev, cfg)
			if err != nil {
				writeErr(w, 409, err)
				return
			}
		}
	}
	var out Order
	err := n.store.orderTransaction(func(s *State) (bool, error) {
		current := s.Orders[id]
		if !owner && current == nil && c.Action == "ask" && c.Version == 0 && c.Text != "" {
			l := s.Own[c.Item]
			if l == nil || l.Rev != c.Revision || l.Body.Status != StatusAvailable {
				return false, errors.New("offer changed, refresh the shop")
			}
			if len(s.Orders) >= 1000 {
				return false, errors.New("shop inbox full, try again later")
			}
			if c.Quantity == 0 {
				c.Quantity = 1
			}
			if c.Quantity < 1 || c.Quantity > max(1, l.Body.Stock+l.Body.Expected) || l.Body.Mode == "" && c.Quantity != 1 {
				return false, errors.New("choose a quantity within the listed batch")
			}
			out = Order{Quantity: c.Quantity, ID: id, Item: l.ID, Revision: l.Rev, Offer: l.Body, State: "requested", Chat: []Note{{Text: c.Text}}}
		} else {
			if current == nil {
				return false, errNotFound
			}
			if c.Version != current.Version {
				return false, errors.New("order changed, refresh before trying again")
			}
			out = *current
			if err := n.move(s, &out, c, owner, checked); err != nil {
				return false, err
			}
		}
		out.Version++
		out.Updated = n.now()
		s.Orders[id] = &out
		return true, nil
	})
	if err != nil {
		writeErr(w, 409, err)
		return
	}
	n.wakeOrders()
	out.LastCommand = ""
	writeJSON(w, 200, out)
}

var wrongStep = errors.New("this step is unavailable, refresh the order")

func (n *Node) move(s *State, o *Order, c change, owner bool, checked *Invoice) error {
	accepted := o.State == "accepted"
	switch c.Action {
	case "message":
		if c.Text == "" || len(o.Chat) >= 100 || o.State == "canceled" || o.State == "complete" {
			return wrongStep
		}
		o.Chat = append(append([]Note(nil), o.Chat...), Note{owner, c.Text})
	case "accept":
		if !owner || o.State != "requested" {
			return wrongStep
		}
		if err := n.hold(s, o, StatusReserved); err != nil {
			return err
		}
		o.State = "accepted"
	case "decline_inspection":
		if owner || !accepted || o.Offer.Mode != "" || o.Invoice != nil {
			return wrongStep
		}
		if err := n.hold(s, o, StatusAvailable); err != nil {
			return err
		}
		o.State = "canceled"
		o.Inspected = false
	case "cancel":
		if o.State != "requested" && (!accepted || o.Invoice != nil) {
			return wrongStep
		}
		if accepted {
			if err := n.hold(s, o, StatusAvailable); err != nil {
				return err
			}
		}
		o.State = "canceled"
		o.Delivery = nil
	case "quote", "check":
		if !owner || !(accepted || c.Action == "check" && o.State == "disputed") || checked == nil || (c.Action == "quote") != (o.Invoice == nil) {
			return wrongStep
		}
		if c.Action == "quote" {
			if o.Offer.Mode == "" && !o.Inspected {
				return errors.New("wait for buyer inspection before requesting payment")
			}
			if o.Offer.Mode != "" && len(o.Delivery) == 0 {
				return errors.New("wait for the delivery address")
			}
			for _, x := range s.Orders {
				if x.Invoice != nil && (x.Invoice.Address == checked.Address || checked.Currency == "btc" && strings.EqualFold(x.Invoice.Address, checked.Address)) {
					return errors.New("use a fresh receiving address in Payments")
				}
			}
		}
		o.Invoice = checked
	case "sent":
		if owner || !accepted || o.Invoice == nil || o.Invoice.Status != "waiting" || n.now() > o.Invoice.Due {
			return wrongStep
		}
		p := *o.Invoice
		p.Status = "buyer reported sending"
		o.Invoice = &p
	case "handoff":
		if !owner || !accepted || checked == nil {
			return wrongStep
		}
		if checked.Status != "depth reached" {
			return errors.New("wallet recheck did not clear this exchange, keep the item and check the wallet again")
		}
		if o.Offer.Mode != "" {
			if len(o.Delivery) == 0 || !textOK(c.Text, 160, true) {
				return errors.New("check delivery details and add a tracking reference")
			}
			o.Tracking = c.Text
		}
		o.Invoice = checked
		o.State = "seller reports handoff"
	case "receive":
		if owner || o.State != "seller reports handoff" {
			return wrongStep
		}
		if err := n.hold(s, o, StatusSold); err != nil {
			return err
		}
		o.State = "complete"
		o.Delivery = nil
	case "inspect":
		if owner || !accepted || o.Offer.Mode != "" || o.Inspected {
			return wrongStep
		}
		o.Inspected = true
	case "address":
		if owner || !accepted || o.Offer.Mode == "" || !textOK(c.Text, 400, true) || o.Invoice != nil {
			return wrongStep
		}
		sealed, err := n.sealAddress(o.ID, c.Text)
		if err != nil {
			return err
		}
		o.Delivery = sealed
	case "review":
		if owner || o.State != "complete" || o.Stars != 0 || c.Stars < 1 || c.Stars > 5 {
			return wrongStep
		}
		o.Stars = c.Stars
	case "arrive":
		if !owner || o.State != "requested" || o.Offer.Mode != "import" || c.Quantity <= 0 {
			return wrongStep
		}
		l := s.Own[o.Item]
		if l == nil || l.Body.Mode != "import" || l.Body.Status != StatusAvailable || l.Body.Expected < c.Quantity || l.Body.Stock+c.Quantity > 100000 {
			return wrongStep
		}
		next := *l
		next.Body.Stock += c.Quantity
		next.Body.Expected -= c.Quantity
		return n.publishStock(s, next)
	case "dispute":
		if !accepted && o.State != "seller reports handoff" {
			return wrongStep
		}
		o.Before = o.State
		o.State = "disputed"
	case "return", "returned", "refund", "refund_received":
		if o.State != "disputed" || o.Invoice == nil {
			return wrongStep
		}
		switch c.Action {
		case "return":
			if owner || o.Before != "seller reports handoff" || o.ReturnClaim {
				return wrongStep
			}
			o.ReturnClaim = true
		case "returned":
			if !owner || !o.ReturnClaim || o.Returned {
				return wrongStep
			}
			o.Returned = true
		case "refund":
			if !owner || o.RefundClaim {
				return wrongStep
			}
			o.RefundClaim = true
		case "refund_received":
			if owner || !o.RefundClaim || o.RefundAcknowledged {
				return wrongStep
			}
			o.RefundAcknowledged = true
		}
		o.Proposal = ""
	case "resume", "end":
		if c.Action == "resume" && (o.RefundClaim || o.ReturnClaim) {
			return wrongStep
		}
		if c.Action == "end" && o.Invoice != nil && !o.RefundAcknowledged {
			// Before any transfer, only the buyer may assert that nothing
			// was sent. The seller must independently recheck on acceptance.
			if o.RefundClaim || o.Before != "accepted" || !o.Invoice.empty() {
				return errors.New("resolve the payment and have the buyer acknowledge the refund first")
			}
			if owner {
				if o.Proposal != "end" || o.ProposedBySeller || checked == nil || !checked.empty() {
					return errors.New("wait for buyer cancellation and recheck the wallet")
				}
				o.Invoice = checked
			}
		}
		if o.State != "disputed" {
			return wrongStep
		}
		if o.Proposal != c.Action || o.ProposedBySeller == owner {
			o.Proposal = c.Action
			o.ProposedBySeller = owner
		} else {
			if c.Action == "end" {
				// A lost parcel cannot go back on the shelf. Only restock a
				// dispatched item once its return is acknowledged by the seller.
				status := StatusAvailable
				if o.Before == "seller reports handoff" && !o.Returned {
					status = StatusSold
				}
				if err := n.hold(s, o, status); err != nil {
					return err
				}
				o.State = "canceled"
				o.Delivery = nil
			} else {
				o.State = o.Before
				if o.Invoice == nil {
					o.Inspected = false
				}
			}
			o.Before = ""
			o.Proposal = ""
		}
	default:
		return wrongStep
	}
	return nil
}

func (n *Node) hold(s *State, o *Order, status string) error {
	l := s.Own[o.Item]
	if l == nil {
		return wrongStep
	}
	if o.Offer.Mode != "" {
		next := *l
		switch status {
		case StatusReserved:
			original, current := o.Offer, l.Body
			original.Stock, original.Expected = current.Stock, current.Expected
			if !reflect.DeepEqual(original, current) || l.Body.Status != StatusAvailable || l.Body.Stock < o.Quantity {
				return errors.New("check revised terms or wait for enough inspected stock")
			}
			next.Body.Stock -= o.Quantity
		case StatusAvailable:
			next.Body.Stock += o.Quantity
		}
		next.Body.Status = StatusAvailable
		if next.Body.Stock+next.Body.Expected == 0 {
			next.Body.Status = StatusSold
			for _, other := range s.Orders {
				if other.ID != o.ID && other.Item == o.Item && other.active() {
					next.Body.Status = StatusReserved
				}
			}
			if status == StatusReserved {
				next.Body.Status = StatusReserved
			}
		}
		return n.publishStock(s, next)
	}
	ref := "shop/" + o.ID
	if status == StatusReserved {
		if l.Rev != o.Revision || l.Body.Status != StatusAvailable || l.Reserved != "" {
			return errors.New("offer changed or already held, ask the buyer to refresh")
		}
	} else if l.Reserved != ref {
		return wrongStep
	}
	next := *l
	next.Body.Status = status
	next.Rev++
	next.Reserved = ""
	if status == StatusReserved {
		next.Reserved = ref
	}
	d, err := SignDoc(n.id, KindListing, l.ID, next.Rev, next.Body)
	if err != nil {
		return err
	}
	if _, err = s.applyDoc(d, "", n.Pub()); err != nil {
		return err
	}
	s.Own[l.ID] = &next
	return nil
}

func (n *Node) observe(r *http.Request, c change, prev *Invoice, cfg *PayConfig) (*Invoice, error) {
	cur := Currencies[c.Currency]
	if cur == nil || cfg == nil || !cfg.Enabled || cfg.Network != "regtest" || cfg.Verifier.Kind != "receipts" {
		return nil, errors.New("set up a local practice wallet in Payments first")
	}
	var p Invoice
	if prev == nil {
		p = Invoice{Currency: c.Currency, Address: cfg.Address, Amount: c.Amount, Depth: max(cfg.MinConf, 1), Due: n.now() + int64(time.Hour/time.Millisecond)}
		if c.Currency == "xmr" {
			p.Depth = max(10, p.Depth)
		}
	} else {
		p = *prev
	}
	amount, err := ParseAmount(p.Amount, cur.Decimals)
	if err != nil || amount == 0 || len(p.Amount) > 30 || ValidateAddress(c.Currency, "regtest", p.Address) != nil {
		return nil, errors.New("check amount and receiving address")
	}
	ms, _, err := findMatches(r.Context(), cfg.Verifier, &Payment{Address: p.Address, Currency: p.Currency, Network: "regtest"})
	if err != nil {
		return nil, errors.New("cannot check wallet, reconnect and retry before exchanging anything")
	}
	if prev == nil && len(ms) > 0 {
		return nil, errors.New("address already used, create a new receiving address")
	}
	p.Observed = p.Observed || len(ms) > 0
	p.Status = receipt(ms, amount, p.Depth, p.Status, n.now() > p.Due)
	if prev != nil && prev.Status == "buyer reported sending" && p.Status == "waiting" {
		p.Status = prev.Status
	}
	p.Checked = n.now()
	return &p, nil
}

func (p *Invoice) empty() bool {
	return !p.Observed && (p.Status == "waiting" || p.Status == "expired, review")
}
func receipt(ms []match, want uint64, depth int, old string, late bool) string {
	var total uint64
	seen := map[string]bool{}
	ready := true
	for _, m := range ms {
		if m.ID == "" || m.Confs < 0 || seen[m.ID] || total+m.Amount < total {
			return "conflict, review"
		}
		seen[m.ID] = true
		total += m.Amount
		if m.Confs < depth {
			ready = false
		}
	}
	if old == "depth reached" && (!ready || total < want) {
		return "reversed, review"
	}
	if strings.Contains(old, "review") && old != "partial, review amount" {
		return old
	}
	if late && old != "depth reached" && old != "confirming" {
		return "expired, review"
	}
	switch {
	case total == 0:
		return "waiting"
	case total < want:
		return "partial, review amount"
	case total > want:
		return "extra payment, review"
	case !ready:
		return "confirming"
	default:
		return "depth reached"
	}
}
