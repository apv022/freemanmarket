package market

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"image"
	_ "image/gif"
	"image/jpeg"
	"image/png"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// Config is how a node starts.
type Config struct {
	DataDir       string
	ShopAddr      string
	SolConnection string
	SolOrders     string
	UIAddr        string        // local UI and API, loopback only
	P2PAddr       string        // where peers connect
	Advertise     string        // endpoint published in the profile (defaults to http://P2PAddr)
	SyncInterval  time.Duration // how often to pull from peers
	Name          string        // initial display name
	Logf          func(format string, args ...any)
}

// Node is one running Freeman Market peer.
type Node struct {
	replica   replica
	orderWake chan struct{}
	syncOK    atomic.Bool
	cfg       Config
	id        *Identity
	store     *Store
	photos    string
	client    *http.Client
	token     string
	logf      func(string, ...any)

	ctx     context.Context
	cancel  context.CancelFunc
	wg      sync.WaitGroup
	kick    chan struct{}
	srv     []*http.Server
	ShopURL string
	UIURL   string
	P2PURL  string
}

// NewNode opens (or creates) the data directory.
func NewNode(cfg Config) (*Node, error) {
	if cfg.SyncInterval == 0 {
		cfg.SyncInterval = 5 * time.Second
	}
	if cfg.Logf == nil {
		cfg.Logf = log.Printf
	}
	if err := os.MkdirAll(filepath.Join(cfg.DataDir, "photos"), 0o700); err != nil {
		return nil, err
	}
	id, err := LoadOrCreateIdentity(filepath.Join(cfg.DataDir, "identity.json"))
	if err != nil {
		return nil, err
	}
	st, err := OpenStore(cfg.DataDir)
	if err != nil {
		return nil, err
	}
	n := &Node{cfg: cfg, id: id, store: st, photos: filepath.Join(cfg.DataDir, "photos"),
		client: &http.Client{Timeout: 15 * time.Second}, token: randomID(16), logf: cfg.Logf, kick: make(chan struct{}, 1)}
	if err := n.upgrade(); err != nil {
		return nil, err
	}
	return n, nil
}

func (n *Node) Pub() string { return n.id.Pub() }

// Invite is the code another person pastes to connect to this node.
func (n *Node) Invite() string { return "fm1:" + n.id.Pub() + "@" + n.P2PURL }

func (n *Node) now() int64 { return time.Now().UnixMilli() }

// ---- profile ----

func (n *Node) myProfileDoc(st *State) *Doc {
	if sd, ok := st.Docs[KindProfile+"/"+n.id.Pub()+"/profile"]; ok {
		return sd.Doc
	}
	return nil
}

// ensureProfile publishes a profile on first start, and refreshes the endpoint and
// discoverable flag if they changed.
func (n *Node) ensureProfile() error {
	var cur ProfileBody
	need := false
	n.store.View(func(st *State) {
		if p := st.profile(n.id.Pub()); p != nil {
			cur = *p
			need = p.Endpoint != n.P2PURL || p.BoxKey != n.id.BoxPub() || p.Discoverable != st.Settings.Discoverable
		} else {
			name := n.cfg.Name
			if name == "" {
				name = "Seller " + n.id.Pub()[:6]
			}
			cur = ProfileBody{Name: name}
			need = true
		}
	})
	if !need {
		return nil
	}
	return n.updateProfile(func(p *ProfileBody) { *p = ProfileBody{Name: cur.Name, Bio: cur.Bio, Area: cur.Area} })
}

func (n *Node) updateProfile(edit func(p *ProfileBody)) error {
	var doc *Doc
	err := n.store.Do(func(st *State) (bool, error) {
		p := ProfileBody{}
		if cur := st.profile(n.id.Pub()); cur != nil {
			p = *cur
		}
		edit(&p)
		p.Endpoint, p.BoxKey, p.Discoverable = n.P2PURL, n.id.BoxPub(), st.Settings.Discoverable
		if err := p.Validate(); err != nil {
			return false, err
		}
		st.ProfileRev++
		d, err := SignDoc(n.id, KindProfile, "profile", st.ProfileRev, p)
		if err != nil {
			return false, err
		}
		if _, err := st.applyDoc(d, "", n.id.Pub()); err != nil {
			return false, err
		}
		doc = d
		return true, nil
	})
	if err == nil {
		go n.pushDocs([]*Doc{doc})
	}
	return err
}

// ---- listings ----

// publicBody is what the network sees: withdrawn listings carry only their status.
func publicBody(b ListingBody) ListingBody {
	if b.Status == StatusArchived || b.Status == StatusDeleted {
		return ListingBody{Status: b.Status}
	}
	return b
}

// saveOwnListing creates or replaces one of this node's listings and publishes a new revision.
func (n *Node) saveOwnListing(id string, edit func(o *OwnListing) error) (*OwnListing, error) {
	var out OwnListing
	var doc *Doc
	err := n.store.Do(func(st *State) (bool, error) {
		o, ok := st.Own[id]
		if !ok {
			if id != "" {
				if d, _ := st.listing(n.id.Pub(), id); d == nil {
					return false, errNotFound
				}
				return false, ErrTombstoned
			}
			o = &OwnListing{ID: randomID(12), Body: ListingBody{Status: StatusAvailable, Created: n.now()}}
		}
		if st.held(id) || strings.HasPrefix(o.Reserved, "shop/") {
			return false, errors.New("finish the shop order first")
		}
		next := *o
		next.Body.Photos = append([]string(nil), o.Body.Photos...)
		next.Body.Accepts = append([]string(nil), o.Body.Accepts...)
		if err := edit(&next); err != nil {
			return false, err
		}
		check := next.Body // the seller keeps the content of an archived listing privately
		if check.Status == StatusArchived {
			check.Status = StatusAvailable
		}
		if err := check.Validate(); err != nil {
			return false, err
		}
		for _, p := range next.Body.Photos {
			if _, err := os.Stat(filepath.Join(n.photos, p)); err != nil {
				return false, errors.New("a photo is missing; upload it again")
			}
		}
		for _, c := range next.Body.Accepts {
			if cfg := st.Settings.Pay[c]; cfg == nil || !cfg.Enabled {
				return false, fmt.Errorf("turn on %s in Payments first", Currencies[c].Name)
			}
		}
		next.Rev++
		if cur, _ := st.listing(n.id.Pub(), next.ID); cur != nil && cur.Rev >= next.Rev {
			next.Rev = cur.Rev + 1
		}
		d, err := SignDoc(n.id, KindListing, next.ID, next.Rev, publicBody(next.Body))
		if err != nil {
			return false, err
		}
		if _, err := st.applyDoc(d, "", n.id.Pub()); err != nil {
			return false, err
		}
		st.Own[next.ID] = &next
		out, doc = next, d
		return true, nil
	})
	if err != nil {
		return nil, err
	}
	go n.pushDocs([]*Doc{doc})
	return &out, nil
}

// deleteOwnListing publishes a final tombstone and forgets the content.
func (n *Node) deleteOwnListing(id string) error {
	var doc *Doc
	err := n.store.Do(func(st *State) (bool, error) {
		o, ok := st.Own[id]
		if !ok {
			return false, errNotFound
		}
		if st.held(id) || strings.HasPrefix(o.Reserved, "shop/") {
			return false, errors.New("finish the shop order first")
		}
		d, err := SignDoc(n.id, KindListing, id, o.Rev+1, ListingBody{Status: StatusDeleted})
		if err != nil {
			return false, err
		}
		if _, err := st.applyDoc(d, "", n.id.Pub()); err != nil {
			return false, err
		}
		delete(st.Own, id)
		for k, t := range st.Threads {
			if t.Seller == n.id.Pub() && t.Listing == id {
				st.Threads[k].Reservation = "canceled"
			}
		}
		doc = d
		n.gcPhotos(st)
		return true, nil
	})
	if err == nil {
		go n.pushDocs([]*Doc{doc})
	}
	return err
}

func (n *Node) gcPhotos(st *State) {
	refs := st.photoRefs()
	ents, _ := os.ReadDir(n.photos)
	for _, e := range ents {
		if hex64.MatchString(e.Name()) && refs[e.Name()] == 0 {
			os.Remove(filepath.Join(n.photos, e.Name()))
		}
	}
}

var errNotFound = errors.New("not found")

// ---- photos ----

const maxPhotoBytes = 6 << 20

// SavePhoto decodes an uploaded image and re-encodes it, which drops metadata such as GPS
// coordinates, and scales it down to at most 1600 pixels on the long side.
func (n *Node) SavePhoto(data []byte) (string, error) {
	if len(data) > maxPhotoBytes {
		return "", errors.New("photo is larger than 6 MB")
	}
	cfg, _, err := image.DecodeConfig(bytes.NewReader(data))
	if err != nil || cfg.Width < 1 || cfg.Height < 1 || cfg.Width > 12000 || cfg.Height > 12000 || int64(cfg.Width)*int64(cfg.Height) > 25000000 {
		return "", errors.New("choose a JPEG, PNG or GIF up to 25 megapixels")
	}
	img, format, err := image.Decode(bytes.NewReader(data))
	if err != nil {
		return "", errors.New("photos must be JPEG, PNG or GIF")
	}
	img = downscale(img, 1600)
	var out bytes.Buffer
	if format == "png" {
		err = png.Encode(&out, img)
	} else {
		err = jpeg.Encode(&out, img, &jpeg.Options{Quality: 85})
	}
	if err != nil {
		return "", err
	}
	return n.storePhoto(out.Bytes())
}

func (n *Node) storePhoto(b []byte) (string, error) {
	sum := sha256.Sum256(b)
	h := hex.EncodeToString(sum[:])
	p := filepath.Join(n.photos, h)
	if _, err := os.Stat(p); err == nil {
		return h, nil
	}
	return h, writeFileAtomic(p, b, 0o600)
}

func downscale(src image.Image, max int) image.Image {
	b := src.Bounds()
	w, h := b.Dx(), b.Dy()
	if w <= max && h <= max {
		return src
	}
	nw, nh := max, h*max/w
	if h > w {
		nw, nh = w*max/h, max
	}
	if nw < 1 {
		nw = 1
	}
	if nh < 1 {
		nh = 1
	}
	dst := image.NewRGBA(image.Rect(0, 0, nw, nh))
	for y := 0; y < nh; y++ {
		y0, y1 := b.Min.Y+y*h/nh, b.Min.Y+(y+1)*h/nh
		for x := 0; x < nw; x++ {
			x0, x1 := b.Min.X+x*w/nw, b.Min.X+(x+1)*w/nw
			var r, g, bl, a, c uint64
			for yy := y0; yy < y1; yy++ {
				for xx := x0; xx < x1; xx++ {
					cr, cg, cb, ca := src.At(xx, yy).RGBA()
					r, g, bl, a, c = r+uint64(cr), g+uint64(cg), bl+uint64(cb), a+uint64(ca), c+1
				}
			}
			if c == 0 {
				c = 1
			}
			i := dst.PixOffset(x, y)
			dst.Pix[i], dst.Pix[i+1], dst.Pix[i+2], dst.Pix[i+3] = uint8(r/c>>8), uint8(g/c>>8), uint8(bl/c>>8), uint8(a/c>>8)
		}
	}
	return dst
}

// ---- messages ----

// send applies a message to the local thread, then queues it for the other party.
func (n *Node) send(t *Thread, m *Message, st *State) error {
	m.ID, m.From, m.Time = randomID(12), n.id.Pub(), n.now()
	m.Seller, m.Listing, m.Buyer = t.Seller, t.Listing, t.Buyer
	if m.Title == "" {
		m.Title = t.Title
	}
	if err := applyMessage(t, m); err != nil {
		return err
	}
	to := t.Seller
	if to == n.id.Pub() {
		to = t.Buyer
	}
	plain, _ := json.Marshal(m)
	st.Outbox = append(st.Outbox, &OutItem{To: to, Plain: plain, Added: n.now()})
	n.wake()
	return nil
}

// OutItem is a message waiting to be delivered. It is sealed at delivery time, when the
// recipient's current profile (endpoint and key) is known.
type OutItem struct {
	To      string          `json:"to"`
	Plain   json.RawMessage `json:"plain"`
	Added   int64           `json:"added"`
	Tries   int             `json:"tries"`
	NextTry int64           `json:"next_try"`
	LastErr string          `json:"last_err,omitempty"`
}

func (n *Node) wake() {
	select {
	case n.kick <- struct{}{}:
	default:
	}
}

// receive handles a delivered envelope.
func (n *Node) receive(e *Envelope) error {
	return n.store.Do(func(st *State) (bool, error) {
		changed := false
		if _, b := st.Blocked[e.From]; b {
			return false, ErrBlocked
		}
		if e.Profile != nil && e.Profile.Author == e.From && e.Profile.Kind == KindProfile {
			if ok, err := st.applyDoc(e.Profile, e.From, n.id.Pub()); err == nil && ok {
				changed = true
			}
		}
		prof := st.profile(e.From)
		if prof == nil {
			return changed, errors.New("unknown sender: include a profile")
		}
		m, err := Open(n.id, e, prof.BoxKey)
		if err != nil {
			return changed, err
		}
		if m.Seller != n.id.Pub() && m.Buyer != n.id.Pub() {
			return changed, errors.New("not my conversation")
		}
		key := ThreadKey(m.Seller, m.Listing, m.Buyer)
		t, ok := st.Threads[key]
		if !ok {
			if m.Seller != n.id.Pub() || !idRe.MatchString(m.Listing) {
				// A seller can only open a conversation about a listing the buyer already asked about.
				return changed, errors.New("no such conversation")
			}
			if _, own := st.Own[m.Listing]; !own {
				return changed, errors.New("no such listing")
			}
			t = &Thread{Key: key, Seller: m.Seller, Buyer: m.Buyer, Listing: m.Listing, Reservation: "none", Payments: map[string]*Payment{}, Title: st.Own[m.Listing].Body.Title}
		}
		if err := applyMessage(t, m); err != nil {
			if errors.Is(err, errDuplicate) {
				return changed, nil
			}
			return changed, err
		}
		t.Unread++
		st.Threads[key] = t
		return true, nil
	})
}

// deliverOutbox tries to send queued messages whose time has come.
func (n *Node) deliverOutbox() {
	type job struct {
		item     *OutItem
		endpoint string
		env      *Envelope
		err      error
	}
	var jobs []*job
	n.store.View(func(st *State) {
		now := n.now()
		prof := n.myProfileDoc(st)
		for _, it := range st.Outbox {
			if it.NextTry > now {
				continue
			}
			j := &job{item: it}
			p := st.profile(it.To)
			if p == nil || p.Endpoint == "" {
				j.err = errors.New("recipient's address is not known yet")
			} else {
				var m Message
				json.Unmarshal(it.Plain, &m)
				j.endpoint = p.Endpoint
				j.env, j.err = Seal(n.id, it.To, p.BoxKey, &m, prof)
			}
			jobs = append(jobs, j)
		}
	})
	for _, j := range jobs {
		if j.err == nil {
			j.err = n.postJSON(j.endpoint+"/p2p/msg", j.env, nil)
		}
	}
	if len(jobs) == 0 {
		return
	}
	n.store.Do(func(st *State) (bool, error) {
		done := map[*OutItem]bool{}
		for _, j := range jobs {
			if j.err == nil {
				done[j.item] = true
				continue
			}
			j.item.Tries++
			j.item.LastErr = j.err.Error()
			back := time.Duration(1<<min(j.item.Tries, 6)) * time.Second
			j.item.NextTry = n.now() + back.Milliseconds()
		}
		keep := st.Outbox[:0]
		for _, it := range st.Outbox {
			if !done[it] {
				keep = append(keep, it)
			}
		}
		st.Outbox = keep
		return true, nil
	})
}

// ---- views ----

// ListingView is a listing as the UI shows it.
type ListingView struct {
	Key      string `json:"key"`
	Author   string `json:"author"`
	ID       string `json:"id"`
	Rev      uint64 `json:"rev"`
	Updated  int64  `json:"updated"`
	Seller   string `json:"seller"`
	Mine     bool   `json:"mine"`
	Favorite bool   `json:"favorite"`
	Verified bool   `json:"verified"`
	ListingBody
}

func (n *Node) listingViews(st *State, filter func(*ListingView) bool) []*ListingView {
	var out []*ListingView
	for k, sd := range st.Docs {
		d := sd.Doc
		if d.Kind != KindListing {
			continue
		}
		var b ListingBody
		if json.Unmarshal(d.Body, &b) != nil {
			continue
		}
		mine := d.Author == n.id.Pub()
		if mine {
			if o, ok := st.Own[d.ID]; ok {
				b = o.Body
			}
		}
		if b.Status == StatusDeleted || (b.Status == StatusArchived && !mine) {
			continue
		}
		name := Short(d.Author)
		if p := st.profile(d.Author); p != nil {
			name = p.Name
		}
		_, fav := st.Favorites[k]
		v := &ListingView{Key: k, Author: d.Author, ID: d.ID, Rev: d.Rev, Updated: d.Time, Seller: name, Mine: mine, Favorite: fav, Verified: true, ListingBody: b}
		if filter == nil || filter(v) {
			out = append(out, v)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Updated > out[j].Updated })
	return out
}

func matchQuery(v *ListingView, q string) bool {
	if q == "" {
		return true
	}
	hay := strings.ToLower(v.Title + " " + v.Description + " " + v.Category + " " + v.Area + " " + v.Seller)
	for _, w := range strings.Fields(strings.ToLower(q)) {
		if !strings.Contains(hay, w) {
			return false
		}
	}
	return true
}
