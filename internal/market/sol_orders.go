package market

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"
)

// An explicit projection prevents newly added private fields from silently
// becoming part of the permanent Sol history. Notes travel individually to
// stay under the Sol entry bound even when catching up after a long outage.
type summary struct {
	ID, Title, State, Mode, Payment, Proposal, Applied        string
	Inspected, DeliveryProvided, Returned, RefundAcknowledged bool
	Quantity, Stars, Notes                                    int
	Updated                                                   int64
	Version                                                   uint64
}

func project(o *Order) summary {
	s := summary{ID: o.ID, Title: o.Offer.Title, State: o.State, Mode: o.Offer.Mode, Payment: "No request", Proposal: o.Proposal, Applied: o.LastCommand, Inspected: o.Inspected, DeliveryProvided: len(o.Delivery) > 0, Returned: o.Returned, RefundAcknowledged: o.RefundAcknowledged, Quantity: o.Quantity, Stars: o.Stars, Notes: len(o.Chat), Updated: o.Updated, Version: o.Version}
	if o.Invoice != nil {
		s.Payment = o.Invoice.Status
	}
	return s
}

type solRecord struct {
	Order    *summary `json:",omitempty"`
	For      string   `json:",omitempty"`
	Note     *Note    `json:",omitempty"`
	Index    int      `json:",omitempty"`
	Rejected string   `json:",omitempty"`
}
type request struct {
	ID, Action, Text string
	Version          uint64
}

func (q request) valid() bool {
	if !hex64.MatchString(q.ID) || q.Version == 0 {
		return false
	}
	switch q.Action {
	case "accept", "cancel", "dispute":
		return q.Text == ""
	case "message":
		return textOK(q.Text, 1000, true)
	}
	return false
}

type replica struct {
	sync.Mutex
	person string
	pos    uint64
	rows   map[string]summary
	notes  map[string][]Note
	done   map[string]bool
}

func (s *replica) read(ctx context.Context, a *solApp, person, anchor string) error {
	if person != s.person {
		s.person = person
		s.pos = 0
		s.rows = map[string]summary{}
		s.notes = map[string][]Note{}
		s.done = map[string]bool{}
	}
	return a.entries(ctx, address(person, "orders."+anchor), s.pos+1, func(e solEntry) {
		s.pos = e.Pos
		var rec solRecord
		if e.Device != anchor || json.Unmarshal(e.Body, &rec) != nil {
			return
		}
		if rec.Rejected != "" {
			s.done[rec.Rejected] = false
		}
		if rec.Note != nil && hex64.MatchString(rec.For) && rec.Index == len(s.notes[rec.For]) && rec.Index < 100 && textOK(rec.Note.Text, 1000, true) {
			s.notes[rec.For] = append(s.notes[rec.For], *rec.Note)
		}
		if o := rec.Order; o != nil && hex64.MatchString(o.ID) && o.Version > s.rows[o.ID].Version && o.Notes == len(s.notes[o.ID]) {
			s.rows[o.ID] = *o
			if o.Applied != "" {
				s.done[o.Applied] = true
			}
		}
	})
}
func (a *solApp) orderIdentity(ctx context.Context, anchor string) (solIdentity, map[string]solDevice, error) {
	me, err := a.identity(ctx)
	var all []solDevice
	if err != nil || a.call(ctx, "devices", nil, &all) != nil {
		return me, nil, solUnavailable
	}
	devices := map[string]solDevice{}
	for _, d := range all {
		devices[d.ID] = d
	}
	if !solID.MatchString(anchor) || !devices[anchor].Anchor || devices[me.Device.ID].ID == "" {
		return me, nil, errors.New("choose a current Anchor in Sol and check the order sync setting")
	}
	return me, devices, nil
}
func (n *Node) solOrders(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	a, err := n.connectedSol()
	if err != nil {
		writeErr(w, 503, err)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
	defer cancel()
	anchor := n.cfg.SolOrders
	me, devices, err := a.orderIdentity(ctx, anchor)
	if err != nil {
		writeErr(w, 409, err)
		return
	}
	s := &n.replica
	s.Lock()
	defer s.Unlock()
	if err := s.read(ctx, a, me.Person.ID, anchor); err != nil {
		writeErr(w, 503, err)
		return
	}
	if r.Method == "POST" {
		var q request
		if !solInput(w, r, &q) {
			return
		}
		q.Text = strings.TrimSpace(q.Text)
		if !q.valid() || s.rows[q.ID].Version != q.Version || me.Device.ID == anchor {
			writeErr(w, 409, wrongStep)
			return
		}
		if err := a.appendPrivate(ctx, "requests."+anchor, "", q); err != nil {
			writeErr(w, 503, err)
			return
		}
		writeJSON(w, 200, true)
		return
	}
	type row struct {
		summary
		Chat   []Note
		Result string
	}
	items := map[string]*row{}
	for id, v := range s.rows {
		items[id] = &row{v, s.notes[id][:v.Notes], ""}
	}
	err = a.entries(ctx, address(me.Person.ID, "requests."+anchor), 1, func(e solEntry) {
		var q request
		if e.Device != me.Device.ID || json.Unmarshal(e.Body, &q) != nil || items[q.ID] == nil {
			return
		}
		item := items[q.ID]
		ok, known := s.done[e.Hash]
		switch {
		case ok:
			item.Result = "Applied by Anchor"
		case known:
			item.Result = "Declined. Check the latest order before retrying."
		case time.Since(e.Time) > 24*time.Hour:
			item.Result = "Request expired. Check the Anchor."
		default:
			item.Result = "Waiting for Anchor. Refresh before trying again."
		}
	})
	if err != nil {
		writeErr(w, 503, err)
		return
	}
	rows := make([]*row, 0, len(items))
	for _, item := range items {
		rows = append(rows, item)
	}
	sort.Slice(rows, func(i, j int) bool { return rows[i].Updated > rows[j].Updated })
	writeJSON(w, 200, map[string]any{"rows": rows, "anchor": devices[anchor], "here": me.Device.ID == anchor, "healthy": n.syncOK.Load()})
}

func (n *Node) wakeOrders() {
	select {
	case n.orderWake <- struct{}{}:
	default:
	}
}
func (n *Node) replicate() {
	defer n.wg.Done()
	for n.ctx.Err() == nil {
		n.followOrders()
		n.syncOK.Store(false)
		select {
		case <-n.ctx.Done():
			return
		case <-time.After(3 * time.Second):
		}
	}
}
func (n *Node) followOrders() {
	a, err := n.connectedSol()
	if err != nil {
		return
	}
	me, _, err := a.orderIdentity(n.ctx, n.cfg.SolOrders)
	if err != nil || me.Device.ID != n.cfg.SolOrders {
		return
	}
	stream, err := a.subscribe(n.ctx, address(me.Person.ID, "requests."+me.Device.ID))
	if err != nil {
		return
	}
	defer stream.Close()
	closed := make(chan struct{})
	go func() { defer close(closed); changes(stream, n.wakeOrders) }()
	var cursor uint64
	for {
		if n.reconcile(a, me, &cursor) != nil {
			return
		}
		n.syncOK.Store(true)
		select {
		case <-closed:
			return
		case <-n.ctx.Done():
			return
		case <-n.orderWake:
		}
	}
}
func (n *Node) reconcile(a *solApp, me solIdentity, cursor *uint64) error {
	ctx, cancel := context.WithTimeout(n.ctx, time.Minute)
	defer cancel()
	anchor := me.Device.ID
	current, devices, err := a.orderIdentity(ctx, anchor)
	if err != nil || current.Device.ID != anchor || current.Person.ID != me.Person.ID {
		return solUnavailable
	}
	s := &n.replica
	s.Lock()
	defer s.Unlock()
	if err := s.read(ctx, a, me.Person.ID, anchor); err != nil {
		return err
	}
	write := func(rec solRecord) error { return a.appendPrivate(ctx, "orders."+anchor, "", rec) }
	var orders []*Order
	n.store.View(func(st *State) {
		for _, o := range st.Orders {
			orders = append(orders, o)
		}
	})
	for _, o := range orders {
		// A stale or divergent local restore must not silently reuse
		// a signed version or splice together two conversations.
		published := s.rows[o.ID]
		if published.Version > o.Version || len(s.notes[o.ID]) > len(o.Chat) || !slices.Equal(s.notes[o.ID], o.Chat[:len(s.notes[o.ID])]) {
			return errors.New("restore conflict")
		}
		if published.Version == o.Version {
			if published != project(o) {
				return errors.New("restore conflict")
			}
			continue
		}
		for i := len(s.notes[o.ID]); i < len(o.Chat); i++ {
			if err := write(solRecord{For: o.ID, Index: i, Note: &o.Chat[i]}); err != nil {
				return err
			}
		}
		v := project(o)
		if err := write(solRecord{Order: &v}); err != nil {
			return err
		}
	}
	if err := s.read(ctx, a, me.Person.ID, anchor); err != nil {
		return err
	}
	var failed error
	err = a.entries(ctx, address(me.Person.ID, "requests."+anchor), *cursor+1, func(e solEntry) {
		if failed != nil {
			return
		}
		*cursor = e.Pos
		if _, seen := s.done[e.Hash]; seen || e.Device == anchor || devices[e.Device].ID == "" {
			return
		}
		var q request
		if json.Unmarshal(e.Body, &q) != nil || !q.valid() {
			return
		}
		age := time.Since(e.Time)
		if age < -time.Minute || age > 24*time.Hour || s.rows[q.ID].Version != q.Version || n.applyRequest(q, e.Hash) != nil {
			failed = write(solRecord{Rejected: e.Hash})
			return
		}
		n.wakeOrders()
	})
	if err != nil {
		return err
	}
	return failed
}
func (n *Node) applyRequest(q request, hash string) error {
	return n.store.orderTransaction(func(st *State) (bool, error) {
		o := st.Orders[q.ID]
		if !q.valid() || o == nil || o.Version != q.Version {
			return false, wrongStep
		}
		next := *o
		if err := n.move(st, &next, change{Action: q.Action, Text: q.Text}, true, nil); err != nil {
			return false, err
		}
		next.Version++
		next.Updated = n.now()
		next.LastCommand = hash
		st.Orders[q.ID] = &next
		return true, nil
	})
}
