package host

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/apv022/sol/sdk/go/sol"
)

// The Sol market is a Sol feed called "market" that holds signed Nostr events: this person's listings, their shop
// names, and a note from each of their keys saying which Sol person it belongs to. It is shared with nobody until the
// owner picks somebody. Orders and messages are the same sealed NIP-59 wraps as everywhere else: they go to the other
// person's Freeman over Sol and are kept in the feed "mail", which is never shared.
//
// The page sees all of it as one more relay, sol://market, so listings, orders, signatures and replacing old versions
// work exactly as they do on Nostr.
const (
	feedMarket = "market"
	feedMail   = "mail"
	mailPath   = "/sol/mail"

	maxPerPerson = 6000 // events kept in memory for one contact
	mailPerMin   = 120  // wraps taken from one contact
	keepQueued   = 14 * 24 * time.Hour
	maxQueued    = 500
	futureSkew   = 15 * 60
)

// SolRelay is the address the page uses for the Sol market.
const SolRelay = "sol://market"

type entry struct {
	Ev      json.RawMessage `json:"ev,omitempty"`
	Bind    json.RawMessage `json:"bind,omitempty"` // mail: the sender's note saying the key is theirs
	From    string          `json:"from,omitempty"` // mail: the Sol person who brought it
	Release []string        `json:"release,omitempty"`
}

type stored struct {
	ev    *Event
	raw   []byte
	owner string // whose feed it is in
	feed  string
}

type letter struct {
	Wrap   json.RawMessage `json:"wrap"`
	Bind   json.RawMessage `json:"bind,omitempty"`
	Person string          `json:"person,omitempty"`
	ID     string          `json:"id,omitempty"`
	At     int64           `json:"at,omitempty"`
}

type listener struct {
	filters []Filter
	send    func(*stored)
}

// Market keeps the readable feeds in memory and answers the page's questions about them.
type Market struct {
	api  sol.API
	me   string
	data string
	now  func() time.Time

	mu     sync.Mutex
	byID   map[string]*stored
	latest map[string]*stored         // owner + coordinate -> newest version
	gone   map[string]int64           // owner + coordinate -> when its author deleted it
	keys   map[string]map[string]bool // Nostr key -> Sol people who proved it is theirs
	people map[string]sol.Contact
	count  map[string]int
	subs   map[*listener]bool
	queue  []*letter
	busy   map[string]bool
	mailed map[string][]time.Time
	kick   chan struct{}
	warm   chan string
}

// NewMarket reads what the feeds hold and follows them until ctx ends.
func NewMarket(ctx context.Context, api sol.API, me, dataDir string) (*Market, error) {
	m := &Market{api: api, me: me, data: dataDir, now: time.Now, byID: map[string]*stored{}, latest: map[string]*stored{}, gone: map[string]int64{},
		keys: map[string]map[string]bool{}, people: map[string]sol.Contact{}, count: map[string]int{}, subs: map[*listener]bool{},
		busy: map[string]bool{}, mailed: map[string][]time.Time{}, kick: make(chan struct{}, 1), warm: make(chan string, 256)}
	if b, err := os.ReadFile(m.queueFile()); err == nil {
		_ = json.Unmarshal(b, &m.queue)
	}
	events, err := api.Events(ctx, sol.EventOptions{People: true}) // first, so nothing falls between reading and following
	if err != nil {
		return nil, err
	}
	m.refreshPeople(ctx)
	feeds, err := api.Feeds(ctx, "")
	if err != nil {
		return nil, err
	}
	for _, f := range feeds {
		m.load(ctx, f.Feed)
	}
	go m.follow(ctx, events)
	go m.deliver(ctx)
	go m.keepPictures(ctx)
	return m, nil
}

func (m *Market) queueFile() string { return filepath.Join(m.data, "outgoing.json") }

func (m *Market) refreshPeople(ctx context.Context) {
	list, err := m.api.People(ctx)
	if err != nil {
		return
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	clear(m.people)
	for _, p := range list {
		m.people[p.ID] = p
	}
}

func (m *Market) load(ctx context.Context, address string) {
	for from := uint64(1); ; {
		es, err := m.api.Read(ctx, address, from, 1000)
		if err != nil || len(es) == 0 {
			return
		}
		for _, e := range es {
			m.apply(e)
			from = e.Pos + 1
		}
	}
}

func (m *Market) follow(ctx context.Context, events <-chan sol.Event) {
	for ev := range events {
		switch {
		case ev.Entry != nil:
			m.apply(*ev.Entry)
		case ev.Feed != nil:
			if ev.Feed.Readable {
				m.load(ctx, ev.Feed.Feed)
			} else {
				m.drop(ev.Feed.Feed)
			}
		case ev.Person != nil:
			m.mu.Lock()
			m.people[ev.Person.ID] = *ev.Person
			m.mu.Unlock()
			m.wake()
		case ev.Type == sol.EventError:
			log.Printf("sol events stopped: %s", ev.Err)
		}
	}
}

// drop forgets a feed somebody stopped sharing.
func (m *Market) drop(address string) {
	owner, _, name, err := sol.ParseAddress(address)
	if err != nil {
		return
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	for id, s := range m.byID {
		if s.owner == owner && s.feed == name {
			delete(m.byID, id)
		}
	}
	for k, s := range m.latest {
		if s.owner == owner && s.feed == name {
			delete(m.latest, k)
		}
	}
	delete(m.count, owner)
}

func marketKind(k int) bool {
	return k == kindProfile || k == kindDelete || k == kindListing || k == kindDraft || k == kindAppData
}

// apply takes one feed entry, whoever wrote it. Nothing in it is believed without its signature.
func (m *Market) apply(e sol.Entry) {
	owner, _, name, err := sol.ParseAddress(e.Feed)
	if err != nil || (name != feedMarket && (name != feedMail || owner != m.me)) {
		return
	}
	var b entry
	if json.Unmarshal(e.Body, &b) != nil || len(b.Ev) == 0 {
		return
	}
	ev, err := parseEvent(b.Ev)
	if err != nil || (name == feedMail) != (ev.Kind == kindWrap) || (name == feedMarket && !marketKind(ev.Kind)) {
		return
	}
	if name == feedMail && b.From != "" {
		m.learnKey(b.Bind, b.From)
	}
	m.put(&stored{ev: ev, raw: ev.json(), owner: owner, feed: name})
}

// learnKey notes that a Nostr key belongs to a Sol person, if the key itself signed that it does.
func (m *Market) learnKey(raw json.RawMessage, person string) string {
	if len(raw) == 0 {
		return ""
	}
	ev, err := parseEvent(raw)
	if err != nil || ev.boundTo() != person {
		return ""
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	m.bind(ev.Pubkey, person)
	return ev.Pubkey
}

func (m *Market) bind(key, person string) {
	if m.keys[key] == nil {
		m.keys[key] = map[string]bool{}
	}
	m.keys[key][person] = true
}

// put stores an event and tells whoever is listening. It reports false when it adds nothing.
func (m *Market) put(s *stored) bool {
	m.mu.Lock()
	if s.ev.CreatedAt > m.now().Unix()+futureSkew || !m.keep(s) {
		m.mu.Unlock()
		return false
	}
	var tell []*listener
	for l := range m.subs {
		if slices.ContainsFunc(l.filters, func(f Filter) bool { return f.matches(s.ev) }) {
			tell = append(tell, l)
		}
	}
	m.mu.Unlock()
	for _, l := range tell {
		l.send(s)
	}
	return true
}

func (m *Market) keep(s *stored) bool {
	ev := s.ev
	if _, ok := m.byID[ev.ID]; ok {
		return false
	}
	if s.owner != m.me && m.count[s.owner] >= maxPerPerson {
		return false
	}
	if ev.boundTo() == s.owner && s.feed == feedMarket {
		m.bind(ev.Pubkey, s.owner)
	}
	at := func(coord string) string { return s.owner + " " + coord }
	if ev.Kind == kindDelete {
		for _, c := range ev.tags("a") {
			if p := strings.SplitN(c, ":", 3); len(p) != 3 || p[1] != ev.Pubkey {
				continue
			}
			m.gone[at(c)] = max(m.gone[at(c)], ev.CreatedAt)
			if old := m.latest[at(c)]; old != nil && old.ev.CreatedAt <= ev.CreatedAt {
				delete(m.latest, at(c))
				m.forget(old)
			}
		}
	} else if c := ev.coord(); c != "" {
		if t, ok := m.gone[at(c)]; ok && ev.CreatedAt <= t {
			return false
		}
		if old := m.latest[at(c)]; old != nil {
			if !ev.newer(old.ev) {
				return false
			}
			m.forget(old)
		}
		m.latest[at(c)] = s
	}
	m.byID[ev.ID] = s
	m.count[s.owner]++
	if s.owner != m.me && ev.Kind == kindListing {
		for _, h := range pictures(s.raw) {
			select {
			case m.warm <- s.owner + " " + h:
			default:
			}
		}
	}
	return true
}

func (m *Market) forget(s *stored) {
	if m.byID[s.ev.ID] == s {
		delete(m.byID, s.ev.ID)
		m.count[s.owner]--
	}
}

// query answers a REQ: for each filter the newest matches first, up to its limit.
func (m *Market) query(filters []Filter) []*stored {
	m.mu.Lock()
	defer m.mu.Unlock()
	seen := map[string]bool{}
	var out []*stored
	for i := range filters {
		var hits []*stored
		for _, s := range m.byID {
			if filters[i].matches(s.ev) {
				hits = append(hits, s)
			}
		}
		sort.Slice(hits, func(a, b int) bool { return hits[a].ev.newer(hits[b].ev) })
		if l := filters[i].Limit; l != nil && *l >= 0 && len(hits) > *l {
			hits = hits[:*l]
		}
		for _, s := range hits {
			if !seen[s.ev.ID] {
				seen[s.ev.ID] = true
				out = append(out, s)
			}
		}
	}
	return out
}

func (m *Market) listen(l *listener)   { m.mu.Lock(); m.subs[l] = true; m.mu.Unlock() }
func (m *Market) unlisten(l *listener) { m.mu.Lock(); delete(m.subs, l); m.mu.Unlock() }

var blobRef = regexp.MustCompile(`sha256:[0-9a-f]{64}`)

func pictures(raw []byte) []string {
	out := blobRef.FindAllString(string(raw), -1)
	slices.Sort(out)
	return slices.Compact(out)
}

// meta is what the page says about a sealed message, which the message itself doesn't show.
type meta struct {
	Self bool            `json:"self"` // our own copy
	Bind json.RawMessage `json:"bind"` // signed note: this buyer or seller key is ours, so they can answer
}

// publish takes an event from the owner's page. The string says why when it isn't nil or "".
func (m *Market) publish(ctx context.Context, raw, extra json.RawMessage) (string, error) {
	ev, err := parseEvent(raw)
	if err != nil {
		return "", err
	}
	if ev.CreatedAt > m.now().Unix()+futureSkew {
		return "", errors.New("dated in the future")
	}
	s := &stored{ev: ev, raw: ev.json(), owner: m.me, feed: feedMarket}
	if ev.Kind == kindWrap {
		var x meta
		_ = json.Unmarshal(extra, &x)
		return m.post(ctx, s, x)
	}
	if !marketKind(ev.Kind) {
		return "", errors.New("the Sol market doesn't take this kind")
	}
	m.mu.Lock()
	_, dup := m.byID[ev.ID]
	old, stale := m.replaces(s)
	body := entry{Ev: s.raw}
	if len(old) > 0 { // pictures of an older version that nothing shows any more
		keep := map[string]bool{}
		for _, h := range pictures(s.raw) {
			keep[h] = true
		}
		for _, x := range m.byID {
			if x.owner == m.me && x.feed == feedMarket && !slices.Contains(old, x) {
				for _, h := range pictures(x.raw) {
					keep[h] = true
				}
			}
		}
		for _, x := range old {
			for _, h := range pictures(x.raw) {
				if !keep[h] && !slices.Contains(body.Release, h) {
					body.Release = append(body.Release, h)
				}
			}
		}
	}
	m.mu.Unlock()
	if dup || stale {
		return "already here", nil
	}
	if _, err := m.api.Append(ctx, feedMarket, body); err != nil {
		return "", errors.New("Sol could not save it")
	}
	m.put(s)
	return "", nil
}

// replaces lists our own versions that s takes the place of, and whether something newer is here already. Call with
// the lock held.
func (m *Market) replaces(s *stored) (old []*stored, stale bool) {
	coords := s.ev.tags("a")
	if s.ev.Kind != kindDelete {
		c := s.ev.coord()
		if t, ok := m.gone[s.owner+" "+c]; ok && s.ev.CreatedAt <= t {
			return nil, true
		}
		coords = []string{c}
	}
	for _, c := range coords {
		x := m.latest[s.owner+" "+c]
		switch {
		case x == nil || x.ev.Pubkey != s.ev.Pubkey:
		case s.ev.Kind == kindDelete && x.ev.CreatedAt > s.ev.CreatedAt:
		case s.ev.Kind != kindDelete && !s.ev.newer(x.ev):
			return nil, true
		default:
			old = append(old, x)
		}
	}
	return old, false
}

// post sends a sealed message to whoever holds the key it is addressed to.
func (m *Market) post(ctx context.Context, s *stored, x meta) (string, error) {
	s.feed = feedMail
	to := s.ev.tag("p")
	m.mu.Lock()
	var people []string
	for p := range m.keys[to] {
		if _, ok := m.people[p]; ok || p == m.me {
			people = append(people, p)
		}
	}
	m.mu.Unlock()
	if x.Self || slices.Contains(people, m.me) {
		if !m.put(s) {
			return "already here", nil
		}
		if _, err := m.api.Append(ctx, feedMail, entry{Ev: s.raw}); err != nil {
			return "", errors.New("Sol could not save it")
		}
		return "", nil
	}
	if len(people) == 0 {
		return "", errors.New("nobody you know on Sol has that key")
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if len(m.queue)+len(people) > maxQueued {
		return "", errors.New("too many messages are waiting")
	}
	for _, p := range people {
		if !slices.ContainsFunc(m.queue, func(l *letter) bool { return l.ID == s.ev.ID && l.Person == p }) {
			m.queue = append(m.queue, &letter{Wrap: s.raw, Bind: x.Bind, Person: p, ID: s.ev.ID, At: m.now().Unix()})
		}
	}
	if err := m.saveQueue(); err != nil {
		return "", errors.New("could not keep the message")
	}
	m.wake()
	return "on its way", nil
}

func (m *Market) saveQueue() error {
	b, err := json.Marshal(m.queue)
	if err != nil {
		return err
	}
	return writeFile(m.queueFile(), b)
}

func (m *Market) wake() {
	select {
	case m.kick <- struct{}{}:
	default:
	}
}

// deliver hands waiting messages over, oldest first for each person, and tries again when somebody comes online.
func (m *Market) deliver(ctx context.Context) {
	tick := time.NewTicker(45 * time.Second)
	defer tick.Stop()
	for n := 0; ; n++ {
		m.mu.Lock()
		for _, l := range m.queue {
			// Somebody who looks offline may still answer, but looking for them is slow, so not on every round.
			if !m.busy[l.Person] && (m.people[l.Person].Online || n%8 == 0) {
				m.busy[l.Person] = true
				go m.deliverTo(ctx, l.Person)
			}
		}
		m.mu.Unlock()
		select {
		case <-ctx.Done():
			return
		case <-m.kick:
		case <-tick.C:
		}
	}
}

func (m *Market) deliverTo(ctx context.Context, person string) {
	for {
		m.mu.Lock()
		i := slices.IndexFunc(m.queue, func(l *letter) bool { return l.Person == person })
		if i < 0 || ctx.Err() != nil {
			delete(m.busy, person)
			m.mu.Unlock()
			return
		}
		l := m.queue[i]
		m.mu.Unlock()
		if m.now().Sub(time.Unix(l.At, 0)) < keepQueued && m.hand(ctx, l) != nil {
			m.mu.Lock()
			delete(m.busy, person)
			m.mu.Unlock()
			return
		}
		m.mu.Lock()
		m.queue = slices.DeleteFunc(m.queue, func(x *letter) bool { return x == l })
		_ = m.saveQueue()
		m.mu.Unlock()
	}
}

// hand gives one message to the person's Freeman, on whichever of their devices has it.
func (m *Market) hand(ctx context.Context, l *letter) error {
	m.mu.Lock()
	devices := []string{""}
	for _, d := range m.people[l.Person].Devices {
		devices = append(devices, d.ID)
	}
	m.mu.Unlock()
	var err error
	for _, d := range devices {
		if err = m.handTo(ctx, l, d); err == nil || errors.Is(err, errRefused) {
			return nil // taken, or never will be
		}
	}
	return err
}

var errRefused = errors.New("refused")

func (m *Market) handTo(ctx context.Context, l *letter, device string) error {
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	conn, err := m.api.Dial(ctx, sol.DialRequest{Person: l.Person, App: AppID, Device: device, Path: mailPath})
	if err != nil {
		return err
	}
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(30 * time.Second))
	b, _ := json.Marshal(letter{Wrap: l.Wrap, Bind: l.Bind})
	if _, err := conn.Write(append(b, '\n')); err != nil {
		return err
	}
	answer, err := bufio.NewReader(io.LimitReader(conn, 64)).ReadString('\n')
	switch strings.TrimSpace(answer) {
	case "ok":
		return nil
	case "no":
		return errRefused
	}
	if err == nil {
		err = errors.New("no answer")
	}
	return err
}

// ServeMail takes a message another Sol person's Freeman brings.
func (m *Market) ServeMail(w http.ResponseWriter, r *http.Request) {
	conn, who, err := sol.AcceptStream(w, r)
	if err != nil {
		return
	}
	m.takeMail(conn, who)
}

func (m *Market) takeMail(conn net.Conn, who sol.Caller) {
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(20 * time.Second))
	line, err := bufio.NewReader(io.LimitReader(conn, 2*MaxEvent)).ReadBytes('\n')
	if err != nil {
		return
	}
	answer := "ok\n"
	if err := m.receive(line, who); errors.Is(err, errRefused) {
		answer = "no\n"
	} else if err != nil {
		answer = "later\n"
	}
	_, _ = conn.Write([]byte(answer))
}

func (m *Market) receive(line []byte, who sol.Caller) error {
	var l letter
	if json.Unmarshal(line, &l) != nil || who.Person == "" || who.IsAgent() || who.App != "" {
		return errRefused
	}
	ev, err := parseEvent(l.Wrap)
	if err != nil || ev.Kind != kindWrap || ev.tag("p") == "" {
		return errRefused
	}
	now := m.now()
	m.mu.Lock()
	recent := slices.DeleteFunc(m.mailed[who.Person], func(t time.Time) bool { return now.Sub(t) > time.Minute })
	full := len(recent) >= mailPerMin
	if !full {
		recent = append(recent, now)
	}
	m.mailed[who.Person] = recent
	_, dup := m.byID[ev.ID]
	m.mu.Unlock()
	if full {
		return errors.New("slow down")
	}
	if dup {
		return nil
	}
	if m.learnKey(l.Bind, who.Person) == "" {
		l.Bind = nil
	}
	s := &stored{ev: ev, raw: ev.json(), owner: m.me, feed: feedMail}
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	if _, err := m.api.Append(ctx, feedMail, entry{Ev: s.raw, Bind: l.Bind, From: who.Person}); err != nil {
		return err // not kept, so they should bring it again
	}
	m.put(s)
	return nil
}

// keepPictures fetches a contact's listing photos while they are online, so they still show when they aren't.
func (m *Market) keepPictures(ctx context.Context) {
	for {
		select {
		case <-ctx.Done():
			return
		case ref := <-m.warm:
			person, hash, _ := strings.Cut(ref, " ")
			c, cancel := context.WithTimeout(ctx, time.Minute)
			if st, err := m.api.StatBlob(c, hash, sol.BlobOptions{From: person}); err == nil && !st.Local && st.Size <= 2<<20 {
				if rc, err := m.api.GetBlob(c, hash, sol.BlobOptions{From: person}); err == nil {
					_, _ = io.Copy(io.Discard, rc)
					rc.Close()
				}
			}
			cancel()
		}
	}
}

// Person is a contact as the page shows them.
type Person struct {
	ID     string `json:"id"`
	Name   string `json:"name"`
	Online bool   `json:"online"`
	Sees   bool   `json:"sees"`  // my Sol listings
	Shows  bool   `json:"shows"` // theirs to me
}

// People lists the owner's contacts and who may see their Sol listings.
func (m *Market) People(ctx context.Context) ([]Person, error) {
	list, err := m.api.People(ctx)
	if err != nil {
		return nil, err
	}
	shares, err := m.api.Shares(ctx, feedMarket)
	if err != nil && !errors.Is(err, sol.Errorf("not_found", "")) {
		return nil, err
	}
	feeds, _ := m.api.Feeds(ctx, "")
	out := []Person{}
	for _, p := range list {
		if p.ID == m.me {
			continue
		}
		sees := slices.ContainsFunc(shares, func(s sol.Share) bool { return s.Person == p.ID })
		shows := slices.ContainsFunc(feeds, func(f sol.FeedInfo) bool { return f.Feed == sol.Address(p.ID, AppID, feedMarket) })
		out = append(out, Person{ID: p.ID, Name: p.DisplayName(), Online: p.Online, Sees: sees, Shows: shows})
	}
	return out, nil
}

// Show lets one contact see the owner's Sol listings, or stops it.
func (m *Market) Show(ctx context.Context, person string, on bool) error {
	req := sol.ShareRequest{Feed: feedMarket, People: []string{person}, Mode: sol.ModeRead}
	if on {
		return m.api.Share(ctx, req)
	}
	return m.api.Unshare(ctx, req)
}

func writeFile(path string, b []byte) error {
	f, err := os.CreateTemp(filepath.Dir(path), ".tmp-")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	if _, err := f.Write(b); err != nil {
		f.Close()
		return err
	}
	if err := f.Sync(); err != nil {
		f.Close()
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	return os.Rename(f.Name(), path)
}
