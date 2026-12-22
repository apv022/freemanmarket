package market

import (
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"os"
	"path/filepath"
	"sort"
	"sync"
	"time"
)

// State is everything a node keeps. Public documents are shared; everything else
// (favorites, blocks, conversations, meetup details, payment requests) stays local.
type State struct {
	Board      map[string]*Feature    `json:"board,omitempty"`
	Orders     map[string]*Order      `json:"orders,omitempty"`
	Version    int                    `json:"version"`
	Docs       map[string]*StoredDoc  `json:"docs"`
	NextSeq    uint64                 `json:"next_seq"`
	Own        map[string]*OwnListing `json:"own"`
	Favorites  map[string]int64       `json:"favorites"` // listing key -> when
	Blocked    map[string]*Block      `json:"blocked"`
	Peers      map[string]*Peer       `json:"peers"` // by endpoint
	Threads    map[string]*Thread     `json:"threads"`
	Outbox     []*OutItem             `json:"outbox"`
	Settings   Settings               `json:"settings"`
	ProfileRev uint64                 `json:"profile_rev"`
}

// StoredDoc is a public document plus where and when this node got it.
type StoredDoc struct {
	Doc      *Doc   `json:"doc"`
	Seq      uint64 `json:"seq"` // local order, used as the sync cursor
	From     string `json:"from,omitempty"`
	Received int64  `json:"received"`
}

// OwnListing is the seller's full private copy of their listing, kept even while the
// public copy is archived.
type OwnListing struct {
	ID       string      `json:"id"`
	Rev      uint64      `json:"rev"`
	Body     ListingBody `json:"body"`
	Reserved string      `json:"reserved,omitempty"` // thread key holding the reservation
}

type Block struct {
	Pub    string `json:"pub"`
	Name   string `json:"name,omitempty"`
	Reason string `json:"reason,omitempty"`
	Time   int64  `json:"time"`
}

type Peer struct {
	Endpoint     string `json:"endpoint"`
	Pub          string `json:"pub,omitempty"`
	Source       string `json:"source"` // invite, inbound, exchange
	Cursor       uint64 `json:"cursor"`
	Added        int64  `json:"added"`
	LastOK       int64  `json:"last_ok,omitempty"`
	LastErr      string `json:"last_err,omitempty"`
	Discoverable bool   `json:"discoverable"`
}

type Settings struct {
	Discoverable bool                  `json:"discoverable"` // others may learn about me from my peers
	FindPeers    bool                  `json:"find_peers"`   // connect to discoverable peers my peers know
	Pay          map[string]*PayConfig `json:"pay"`
}

// Store guards State and persists it atomically after each change.
type Store struct {
	mu   sync.Mutex
	path string
	st   *State
}

func newState() *State {
	return &State{
		Board: map[string]*Feature{}, Orders: map[string]*Order{}, Version: 1, Docs: map[string]*StoredDoc{}, Own: map[string]*OwnListing{}, Favorites: map[string]int64{},
		Blocked: map[string]*Block{}, Peers: map[string]*Peer{}, Threads: map[string]*Thread{},
		Settings: Settings{Pay: map[string]*PayConfig{}},
	}
}

// OpenStore loads state.json from dir, or starts empty.
func OpenStore(dir string) (*Store, error) {
	s := &Store{path: filepath.Join(dir, "state.json"), st: newState()}
	b, err := os.ReadFile(s.path)
	if errors.Is(err, os.ErrNotExist) {
		return s, s.saveLocked()
	}
	if err != nil {
		return nil, err
	}
	if err := json.Unmarshal(b, s.st); err != nil {
		return nil, fmt.Errorf("state file: %w", err)
	}
	fresh := newState()
	if s.st.Docs == nil {
		s.st.Docs = fresh.Docs
	}
	if s.st.Own == nil {
		s.st.Own = fresh.Own
	}
	if s.st.Favorites == nil {
		s.st.Favorites = fresh.Favorites
	}
	if s.st.Blocked == nil {
		s.st.Blocked = fresh.Blocked
	}
	if s.st.Peers == nil {
		s.st.Peers = fresh.Peers
	}
	if s.st.Threads == nil {
		s.st.Threads = fresh.Threads
	}
	if s.st.Settings.Pay == nil {
		s.st.Settings.Pay = fresh.Settings.Pay
	}
	return s, nil
}

// Do runs fn with the state locked and saves if fn reports a change.
func (s *Store) Do(fn func(st *State) (changed bool, err error)) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	changed, err := fn(s.st)
	if changed {
		if serr := s.saveLocked(); serr != nil && err == nil {
			err = serr
		}
	}
	return err
}

// View runs fn with the state locked, read-only.
func (s *Store) View(fn func(st *State)) {
	s.mu.Lock()
	defer s.mu.Unlock()
	fn(s.st)
}

func (s *Store) saveLocked() error {
	b, err := json.Marshal(s.st)
	if err != nil {
		return err
	}
	return writeFileAtomic(s.path, b, 0o600)
}

func writeFileAtomic(path string, data []byte, mode os.FileMode) error {
	dir := filepath.Dir(path)
	f, err := os.CreateTemp(dir, ".tmp-*")
	if err != nil {
		return err
	}
	tmp := f.Name()
	defer os.Remove(tmp)
	if _, err := f.Write(data); err != nil {
		f.Close()
		return err
	}
	if err := f.Chmod(mode); err != nil {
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
	if err := os.Rename(tmp, path); err != nil {
		return err
	}
	if d, err := os.Open(dir); err == nil {
		d.Sync()
		d.Close()
	}
	return nil
}

// applyDoc stores a verified document if it is newer than what we hold. self is our own
// public key: our own documents only ever come from us.
func (st *State) applyDoc(d *Doc, from, self string) (bool, error) {
	if err := d.Verify(); err != nil {
		return false, err
	}
	if _, blocked := st.Blocked[d.Author]; blocked {
		return false, ErrBlocked
	}
	if d.Author == self && from != "" {
		return false, ErrNotOwner
	}
	key := d.Key()
	if cur, ok := st.Docs[key]; ok {
		if d.Kind == KindListing && listingStatus(cur.Doc) == StatusDeleted {
			if d.Rev == cur.Doc.Rev && d.Sig == cur.Doc.Sig {
				return false, nil
			}
			return false, ErrTombstoned
		}
		if d.Rev < cur.Doc.Rev || (d.Rev == cur.Doc.Rev && d.Sig == cur.Doc.Sig) {
			return false, nil // already have this or newer
		}
		if d.Rev == cur.Doc.Rev {
			return false, ErrStale // same revision, different content: keep the first
		}
	}
	st.NextSeq++
	st.Docs[key] = &StoredDoc{Doc: d, Seq: st.NextSeq, From: from, Received: time.Now().UnixMilli()}
	return true, nil
}

func listingStatus(d *Doc) string {
	var b ListingBody
	json.Unmarshal(d.Body, &b)
	return b.Status
}

func (st *State) listing(author, id string) (*Doc, *ListingBody) {
	sd, ok := st.Docs[KindListing+"/"+author+"/"+id]
	if !ok {
		return nil, nil
	}
	var b ListingBody
	if json.Unmarshal(sd.Doc.Body, &b) != nil {
		return nil, nil
	}
	return sd.Doc, &b
}

func (st *State) profile(author string) *ProfileBody {
	sd, ok := st.Docs[KindProfile+"/"+author+"/profile"]
	if !ok {
		return nil
	}
	var b ProfileBody
	if json.Unmarshal(sd.Doc.Body, &b) != nil {
		return nil
	}
	return &b
}

// docsSince returns documents in local order after cursor, skipping blocked authors.
func (st *State) docsSince(cursor uint64, limit int) ([]*Doc, uint64, bool) {
	var all []*StoredDoc
	for _, sd := range st.Docs {
		if sd.Seq > cursor {
			if _, b := st.Blocked[sd.Doc.Author]; !b {
				all = append(all, sd)
			}
		}
	}
	sort.Slice(all, func(i, j int) bool { return all[i].Seq < all[j].Seq })
	more := false
	if len(all) > limit {
		all, more = all[:limit], true
	}
	next := cursor
	out := make([]*Doc, 0, len(all))
	for _, sd := range all {
		out = append(out, sd.Doc)
		next = sd.Seq
	}
	if !more {
		next = st.NextSeq
	}
	return out, next, more
}

// photoRefs counts how many stored listings (and our own private copies) use each photo.
func (st *State) photoRefs() map[string]int {
	refs := map[string]int{}
	for _, sd := range st.Docs {
		if sd.Doc.Kind != KindListing {
			continue
		}
		var b ListingBody
		json.Unmarshal(sd.Doc.Body, &b)
		for _, p := range b.Photos {
			refs[p]++
		}
	}
	for _, o := range st.Own {
		for _, p := range o.Body.Photos {
			refs[p]++
		}
	}
	return refs
}

// orderTransaction commits stock, signed revision and private order together.
// Only the maps touched by order updates need copying. Entries are replaced,
// never edited through old pointers.
func (s *Store) orderTransaction(fn func(*State) (bool, error)) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	next := *s.st
	next.Orders = maps.Clone(s.st.Orders)
	next.Own = maps.Clone(s.st.Own)
	next.Docs = maps.Clone(s.st.Docs)
	changed, err := fn(&next)
	if !changed || err != nil {
		return err
	}
	prev := s.st
	s.st = &next
	if err := s.saveLocked(); err != nil {
		s.st = prev
		return errors.New("could not save order, check disk space and retry")
	}
	return nil
}
