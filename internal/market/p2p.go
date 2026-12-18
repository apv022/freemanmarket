package market

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

// The peer protocol is plain HTTP+JSON on its own listener, separate from the local UI.
// Everything a peer serves is either signed public documents, content-addressed photos,
// or encrypted direct messages addressed to this node.

func (n *Node) p2pMux() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /p2p/hello", n.p2pHelloGet)
	mux.HandleFunc("POST /p2p/hello", n.p2pHelloPost)
	mux.HandleFunc("GET /p2p/docs", n.p2pDocsGet)
	mux.HandleFunc("POST /p2p/docs", n.p2pDocsPost)
	mux.HandleFunc("GET /p2p/photos/{hash}", n.p2pPhoto)
	mux.HandleFunc("POST /p2p/msg", n.p2pMsg)
	mux.HandleFunc("GET /p2p/peers", n.p2pPeers)
	return http.MaxBytesHandler(mux, 2<<20)
}

func writeJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	json.NewEncoder(w).Encode(v)
}

func writeErr(w http.ResponseWriter, code int, err error) {
	writeJSON(w, code, map[string]string{"error": err.Error()})
}

type helloResp struct {
	Profile *Doc `json:"profile"`
}

func (n *Node) p2pHelloGet(w http.ResponseWriter, r *http.Request) {
	var d *Doc
	n.store.View(func(st *State) { d = n.myProfileDoc(st) })
	writeJSON(w, 200, helloResp{Profile: d})
}

// p2pHelloPost is a peer introducing itself; we keep it as an inbound peer unless blocked.
func (n *Node) p2pHelloPost(w http.ResponseWriter, r *http.Request) {
	var req helloResp
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil || req.Profile == nil || req.Profile.Kind != KindProfile {
		writeErr(w, 400, errors.New("bad hello"))
		return
	}
	var mine *Doc
	err := n.store.Do(func(st *State) (bool, error) {
		mine = n.myProfileDoc(st)
		d := req.Profile
		if d.Author == n.id.Pub() {
			return false, errors.New("that is me")
		}
		changed, err := st.applyDoc(d, d.Author, n.id.Pub())
		if err != nil {
			return false, err
		}
		p := st.profile(d.Author)
		if p == nil || p.Endpoint == "" {
			return changed, nil
		}
		peer, ok := st.Peers[p.Endpoint]
		if !ok {
			peer = &Peer{Endpoint: p.Endpoint, Source: "inbound", Added: n.now()}
			st.Peers[p.Endpoint] = peer
			changed = true
		}
		if peer.Pub != d.Author || peer.Discoverable != p.Discoverable {
			peer.Pub, peer.Discoverable, changed = d.Author, p.Discoverable, true
		}
		return changed, nil
	})
	if err != nil {
		writeErr(w, 403, err)
		return
	}
	n.wake()
	writeJSON(w, 200, helloResp{Profile: mine})
}

type docsResp struct {
	Docs []*Doc `json:"docs"`
	Next uint64 `json:"next"`
	More bool   `json:"more"`
}

func (n *Node) p2pDocsGet(w http.ResponseWriter, r *http.Request) {
	since, _ := strconv.ParseUint(r.URL.Query().Get("since"), 10, 64)
	var resp docsResp
	n.store.View(func(st *State) {
		if since > st.NextSeq {
			since = 0 // our counter is behind the peer's cursor (fresh data dir): start over
		}
		resp.Docs, resp.Next, resp.More = st.docsSince(since, 200)
	})
	writeJSON(w, 200, resp)
}

type pushResult struct {
	Key    string `json:"key"`
	Result string `json:"result"`
}

func (n *Node) p2pDocsPost(w http.ResponseWriter, r *http.Request) {
	var req docsResp
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil || len(req.Docs) > 200 {
		writeErr(w, 400, errors.New("bad push"))
		return
	}
	from := r.Header.Get("X-FM-From")
	if !hex64.MatchString(from) {
		from = "unknown"
	}
	res := n.applyDocs(req.Docs, from, "")
	writeJSON(w, 200, map[string]any{"results": res})
}

// applyDocs stores documents from a peer and fetches photos for new listings.
func (n *Node) applyDocs(docs []*Doc, from, photoSource string) []pushResult {
	var res []pushResult
	var fetch []string
	n.store.Do(func(st *State) (bool, error) {
		changed := false
		for _, d := range docs {
			if d == nil {
				continue
			}
			ok, err := st.applyDoc(d, from, n.id.Pub())
			r := pushResult{Key: d.Key(), Result: "unchanged"}
			switch {
			case err != nil:
				r.Result = "rejected: " + err.Error()
			case ok:
				r.Result, changed = "stored", true
				if d.Kind == KindListing {
					var b ListingBody
					json.Unmarshal(d.Body, &b)
					if b.Status == StatusDeleted || b.Status == StatusArchived {
						n.gcPhotos(st)
					}
					for _, p := range b.Photos {
						if _, err := os.Stat(filepath.Join(n.photos, p)); err != nil {
							fetch = append(fetch, p)
						}
					}
				}
				if d.Kind == KindProfile {
					var b ProfileBody
					json.Unmarshal(d.Body, &b)
					if p, ok := st.Peers[b.Endpoint]; ok && p.Pub == d.Author {
						p.Discoverable = b.Discoverable
					}
					// a known peer moved to a new address: follow it (its profile is signed)
					if b.Endpoint != "" {
						for ep, p := range st.Peers {
							if p.Pub == d.Author && ep != b.Endpoint {
								delete(st.Peers, ep)
								if _, taken := st.Peers[b.Endpoint]; !taken {
									p.Endpoint, p.Discoverable = b.Endpoint, b.Discoverable
									st.Peers[b.Endpoint] = p
								}
							}
						}
					}
				}
			}
			res = append(res, r)
		}
		return changed, nil
	})
	for _, h := range fetch {
		n.fetchPhoto(h, photoSource)
	}
	return res
}

func (n *Node) fetchPhoto(hash, source string) {
	var sources []string
	if source != "" {
		sources = append(sources, source)
	}
	n.store.View(func(st *State) {
		for ep := range st.Peers {
			if ep != source {
				sources = append(sources, ep)
			}
		}
	})
	for _, src := range sources {
		resp, err := n.client.Get(src + "/p2p/photos/" + hash)
		if err != nil {
			continue
		}
		b, err := io.ReadAll(io.LimitReader(resp.Body, maxPhotoBytes+1))
		resp.Body.Close()
		if err != nil || resp.StatusCode != 200 || len(b) > maxPhotoBytes {
			continue
		}
		sum := sha256.Sum256(b)
		if hex.EncodeToString(sum[:]) != hash {
			continue // a peer cannot swap a photo: it is addressed by its hash
		}
		n.storePhoto(b)
		return
	}
}

func (n *Node) p2pPhoto(w http.ResponseWriter, r *http.Request) {
	h := r.PathValue("hash")
	if !hex64.MatchString(h) {
		http.NotFound(w, r)
		return
	}
	referenced := false
	n.store.View(func(st *State) {
		for _, sd := range st.Docs {
			if sd.Doc.Kind == KindListing && strings.Contains(string(sd.Doc.Body), h) {
				referenced = true
				return
			}
		}
	})
	if !referenced {
		http.NotFound(w, r) // only photos of public listings are served
		return
	}
	http.ServeFile(w, r, filepath.Join(n.photos, h))
}

func (n *Node) p2pMsg(w http.ResponseWriter, r *http.Request) {
	var e Envelope
	if err := json.NewDecoder(r.Body).Decode(&e); err != nil {
		writeErr(w, 400, errors.New("bad envelope"))
		return
	}
	if err := n.receive(&e); err != nil {
		writeErr(w, 403, err)
		return
	}
	writeJSON(w, 200, map[string]bool{"ok": true})
}

type peerInfo struct {
	Endpoint string `json:"endpoint"`
	Pub      string `json:"pub"`
}

// p2pPeers shares only peers whose own signed profile says they want to be discoverable.
func (n *Node) p2pPeers(w http.ResponseWriter, r *http.Request) {
	var out []peerInfo
	n.store.View(func(st *State) {
		if st.Settings.Discoverable {
			out = append(out, peerInfo{Endpoint: n.P2PURL, Pub: n.id.Pub()})
		}
		for _, p := range st.Peers {
			if p.Pub == "" {
				continue
			}
			if prof := st.profile(p.Pub); prof != nil && prof.Discoverable && prof.Endpoint == p.Endpoint {
				if _, b := st.Blocked[p.Pub]; !b {
					out = append(out, peerInfo{Endpoint: p.Endpoint, Pub: p.Pub})
				}
			}
		}
	})
	writeJSON(w, 200, map[string]any{"peers": out})
}

// ---- client side ----

func (n *Node) postJSON(url string, body, out any) error {
	b, _ := json.Marshal(body)
	req, _ := http.NewRequest("POST", url, bytes.NewReader(b))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-FM-From", n.id.Pub())
	resp, err := n.client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	rb, _ := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if resp.StatusCode != 200 {
		var e struct{ Error string }
		json.Unmarshal(rb, &e)
		if e.Error == "" {
			e.Error = resp.Status
		}
		return errors.New(e.Error)
	}
	if out != nil {
		return json.Unmarshal(rb, out)
	}
	return nil
}

func (n *Node) getJSON(url string, out any) error {
	resp, err := n.client.Get(url)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		return errors.New(resp.Status)
	}
	return json.NewDecoder(io.LimitReader(resp.Body, 8<<20)).Decode(out)
}

// ParseInvite reads "fm1:<pubkey>@<endpoint>".
func ParseInvite(s string) (pub, endpoint string, err error) {
	s = strings.TrimSpace(s)
	rest, ok := strings.CutPrefix(s, "fm1:")
	if !ok {
		return "", "", errors.New("an invite starts with fm1:")
	}
	pub, endpoint, ok = strings.Cut(rest, "@")
	endpoint = strings.TrimRight(endpoint, "/")
	if !ok || !hex64.MatchString(pub) || checkEndpoint(endpoint) != nil {
		return "", "", errors.New("that invite code is not complete")
	}
	return pub, endpoint, nil
}

// AddPeer connects to a peer from an invite: both sides exchange signed profiles, and the
// profile must be signed by the key in the invite.
func (n *Node) AddPeer(invite string) error {
	pub, ep, err := ParseInvite(invite)
	if err != nil {
		return err
	}
	if pub == n.id.Pub() {
		return errors.New("that is your own invite")
	}
	var blocked bool
	n.store.View(func(st *State) { _, blocked = st.Blocked[pub] })
	if blocked {
		return errors.New("you blocked this seller; unblock them first")
	}
	if err := n.hello(ep, pub, "invite"); err != nil {
		return err
	}
	n.wake()
	return nil
}

func (n *Node) hello(ep, wantPub, source string) error {
	var mine *Doc
	n.store.View(func(st *State) { mine = n.myProfileDoc(st) })
	var resp helloResp
	if err := n.postJSON(ep+"/p2p/hello", helloResp{Profile: mine}, &resp); err != nil {
		return fmt.Errorf("could not reach that peer: %w", err)
	}
	if resp.Profile == nil || resp.Profile.Author != wantPub {
		return errors.New("the peer answered with a different key than the invite")
	}
	return n.store.Do(func(st *State) (bool, error) {
		if _, err := st.applyDoc(resp.Profile, wantPub, n.id.Pub()); err != nil {
			return false, err
		}
		p, ok := st.Peers[ep]
		if !ok {
			p = &Peer{Endpoint: ep, Source: source, Added: n.now()}
			st.Peers[ep] = p
		}
		if p.Pub != wantPub {
			p.Pub, p.Cursor = wantPub, 0
		}
		if prof := st.profile(wantPub); prof != nil {
			p.Discoverable = prof.Discoverable
		}
		p.LastOK, p.LastErr = n.now(), ""
		return true, nil
	})
}

// pushDocs sends fresh documents to every peer right away; pulling would get them too.
func (n *Node) pushDocs(docs []*Doc) {
	var eps []string
	n.store.View(func(st *State) {
		for ep, p := range st.Peers {
			if _, b := st.Blocked[p.Pub]; !b {
				eps = append(eps, ep)
			}
		}
	})
	for _, ep := range eps {
		n.postJSON(ep+"/p2p/docs", docsResp{Docs: docs}, nil)
	}
}

// syncPeer pulls new documents from one peer.
func (n *Node) syncPeer(ep string) error {
	var cursor uint64
	var pub string
	var blocked bool
	n.store.View(func(st *State) {
		if p, ok := st.Peers[ep]; ok {
			cursor, pub = p.Cursor, p.Pub
			_, blocked = st.Blocked[p.Pub]
		}
	})
	if blocked {
		return nil
	}
	if pub == "" {
		var h helloResp
		if err := n.getJSON(ep+"/p2p/hello", &h); err != nil {
			return err
		}
		if h.Profile == nil {
			return errors.New("peer has no profile")
		}
		if err := n.hello(ep, h.Profile.Author, ""); err != nil {
			return err
		}
	}
	for i := 0; i < 50; i++ {
		var resp docsResp
		if err := n.getJSON(fmt.Sprintf("%s/p2p/docs?since=%d", ep, cursor), &resp); err != nil {
			return err
		}
		n.applyDocs(resp.Docs, ep, ep)
		cursor = resp.Next
		n.store.Do(func(st *State) (bool, error) {
			if p, ok := st.Peers[ep]; ok {
				p.Cursor = cursor
			}
			return true, nil
		})
		if !resp.More {
			break
		}
	}
	return nil
}

// exchangePeers learns discoverable peers from a peer, if this node opted in.
func (n *Node) exchangePeers(ep string) {
	var resp struct {
		Peers []peerInfo `json:"peers"`
	}
	if n.getJSON(ep+"/p2p/peers", &resp) != nil {
		return
	}
	for _, pi := range resp.Peers {
		if len(resp.Peers) > 100 || pi.Pub == n.id.Pub() || checkEndpoint(pi.Endpoint) != nil || !hex64.MatchString(pi.Pub) {
			continue
		}
		known := false
		n.store.View(func(st *State) {
			_, known = st.Peers[pi.Endpoint]
			if _, b := st.Blocked[pi.Pub]; b {
				known = true
			}
		})
		if !known {
			n.hello(pi.Endpoint, pi.Pub, "exchange")
		}
	}
}

func (n *Node) syncAll() {
	var eps []string
	var find bool
	n.store.View(func(st *State) {
		find = st.Settings.FindPeers
		for ep := range st.Peers {
			eps = append(eps, ep)
		}
	})
	for _, ep := range eps {
		err := n.syncPeer(ep)
		if err == nil && find {
			n.exchangePeers(ep)
		}
		n.store.Do(func(st *State) (bool, error) {
			p, ok := st.Peers[ep]
			if !ok {
				return false, nil
			}
			if err != nil {
				p.LastErr = err.Error()
			} else {
				p.LastOK, p.LastErr = n.now(), ""
			}
			return true, nil
		})
	}
}

func (n *Node) loop() {
	defer n.wg.Done()
	t := time.NewTicker(n.cfg.SyncInterval)
	defer t.Stop()
	payT := time.NewTicker(15 * time.Second)
	defer payT.Stop()
	n.syncAll()
	for {
		n.deliverOutbox()
		select {
		case <-n.ctx.Done():
			return
		case <-t.C:
			n.syncAll()
		case <-payT.C:
			n.autoCheckPayments()
		case <-n.kick:
			n.deliverOutbox()
			n.syncAll()
		}
	}
}
