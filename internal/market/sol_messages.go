package market

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"sort"
	"strings"
	"time"
)

var solID = regexp.MustCompile(`^[a-z2-7]{52}$`)

type solDevice struct {
	ID, Name       string
	Anchor, Online bool
}
type solIdentity struct {
	Person, Device solDevice
	App            struct{ ID string }
}
type solContact struct {
	ID, Name, Petname string
	ProfileName       string `json:"profile_name"`
	Online, Renamed   bool
	Incoming          []string `json:"shares_with_me"`
}
type solEntry struct {
	Feed, Device, Hash string
	Pos                uint64
	Time               time.Time
	Body               json.RawMessage
}

func (a *solApp) identity(ctx context.Context) (solIdentity, error) {
	var me solIdentity
	if a.call(ctx, "whoami", nil, &me) != nil || me.App.ID != a.ID || !solID.MatchString(me.Person.ID) || !solID.MatchString(me.Device.ID) {
		return me, solUnavailable
	}
	return me, nil
}
func address(person, feed string) string { return person + "/freemanmarket/" + feed }

// Read from a local replica only. Limit page size even for malformed entries.
// Use the local cursor for pagination, never for cross-device ordering.
func (a *solApp) entries(ctx context.Context, addr string, from uint64, visit func(solEntry)) error {
	for {
		var page []solEntry
		if err := a.call(ctx, fmt.Sprintf("feeds/%s?from=%d&limit=20", addr, from), nil, &page); err != nil {
			return err
		}
		for _, e := range page {
			if e.Feed != addr || e.Pos < from {
				return solUnavailable
			}
			from = e.Pos + 1
			visit(e)
		}
		if len(page) < 20 {
			return nil
		}
	}
}
func (a *solApp) appendPrivate(ctx context.Context, feed, recipient string, body any) error {
	var shares []struct{ Person, Mode string }
	if err := a.call(ctx, "shares?feed="+feed, nil, &shares); err != nil {
		return err
	}
	for _, sh := range shares {
		if recipient == "" || sh.Person != recipient || sh.Mode != "read" {
			return errors.New("unexpected sharing permissions, check this app in Sol")
		}
	}
	if recipient != "" && len(shares) == 0 {
		if err := a.call(ctx, "shares", map[string]any{"feed": feed, "people": []string{recipient}, "mode": "read"}, nil); err != nil {
			return err
		}
	}
	return a.call(ctx, "feeds/"+feed+"/append", map[string]any{"body": body}, nil)
}
func solInput(w http.ResponseWriter, r *http.Request, v any) bool {
	d := json.NewDecoder(http.MaxBytesReader(w, r.Body, 8192))
	d.DisallowUnknownFields()
	if d.Decode(v) != nil || d.Decode(&struct{}{}) != io.EOF {
		writeErr(w, 400, wrongStep)
		return false
	}
	return true
}

type directMessage struct{ To, Text string }

func (n *Node) solMessages(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	a, err := n.connectedSol()
	if err != nil {
		writeErr(w, 503, err)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 12*time.Second)
	defer cancel()
	me, err := a.identity(ctx)
	var people []solContact
	if err != nil || a.call(ctx, "people", nil, &people) != nil {
		writeErr(w, 503, solUnavailable)
		return
	}
	id := r.PathValue("person")
	if id == "" {
		for i, p := range people {
			if p.Renamed {
				people[i].Name = p.Petname
			} else if p.ProfileName != "" {
				people[i].Name = p.ProfileName
			}
			people[i].Incoming = nil
		}
		writeJSON(w, 200, people)
		return
	}
	paired, incoming := false, false
	feed := "dm." + id
	reply := "dm." + me.Person.ID
	for _, p := range people {
		if p.ID == id && solID.MatchString(id) {
			paired = true
			incoming = contains(p.Incoming, "freemanmarket/"+reply)
		}
	}
	if !paired {
		writeErr(w, 403, errors.New("choose a current Sol contact"))
		return
	}
	if r.Method == "POST" {
		var in struct{ Text string }
		if !solInput(w, r, &in) {
			return
		}
		if !textOK(in.Text, 1000, true) {
			writeErr(w, 400, errors.New("use 1 to 1,000 characters"))
			return
		}
		if err := a.appendPrivate(ctx, feed, id, directMessage{id, strings.TrimSpace(in.Text)}); err != nil {
			writeErr(w, 503, err)
			return
		}
		writeJSON(w, 200, true)
		return
	}
	type bubble struct {
		Mine bool
		Text string
		Time time.Time
		Hash string
	}
	var chat []bubble
	read := func(person, name, to string, mine bool) error {
		addr := address(person, name)
		var feeds []struct {
			Feed string
			Pos  uint64
		}
		if err := a.call(ctx, "feeds?owner="+person, nil, &feeds); err != nil {
			return err
		}
		for _, f := range feeds {
			if f.Feed == addr {
				from := uint64(1)
				if f.Pos > 100 {
					from = f.Pos - 99
				}
				return a.entries(ctx, addr, from, func(e solEntry) {
					var m directMessage
					if json.Unmarshal(e.Body, &m) == nil && m.To == to && textOK(m.Text, 1000, true) {
						chat = append(chat, bubble{mine, m.Text, e.Time, e.Hash})
					}
				})
			}
		}
		return nil
	}
	if read(me.Person.ID, feed, id, true) != nil || incoming && read(id, reply, me.Person.ID, false) != nil {
		writeErr(w, 503, solUnavailable)
		return
	}
	sort.Slice(chat, func(i, j int) bool {
		if chat[i].Time.Equal(chat[j].Time) {
			return chat[i].Hash < chat[j].Hash
		}
		return chat[i].Time.Before(chat[j].Time)
	})
	writeJSON(w, 200, chat)
}

// Subscribe before reading the replica. A reconnect starts with a fresh read.
// No feed contents or Sol credentials are proxied to the browser.
func (a *solApp) subscribe(ctx context.Context, feeds ...string) (io.ReadCloser, error) {
	req, err := http.NewRequestWithContext(ctx, "GET", a.API+"/v1/events?people=1&feeds="+strings.Join(feeds, ","), nil)
	if err != nil {
		return nil, solUnavailable
	}
	req.Header.Set("Authorization", "Bearer "+a.Token)
	client := http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	res, err := client.Do(req)
	if err != nil {
		return nil, solUnavailable
	}
	if res.StatusCode != 200 {
		res.Body.Close()
		return nil, solUnavailable
	}
	return res.Body, nil
}
func changes(stream io.Reader, notify func()) {
	lines := bufio.NewScanner(stream)
	lines.Buffer(nil, 512<<10)
	for lines.Scan() {
		if strings.HasPrefix(lines.Text(), "event:") {
			notify()
		}
	}
}
func (n *Node) solEvents(w http.ResponseWriter, r *http.Request) {
	a, err := n.connectedSol()
	if err != nil {
		writeErr(w, 503, err)
		return
	}
	me, err := a.identity(r.Context())
	id := r.PathValue("person")
	if err != nil || !solID.MatchString(id) {
		writeErr(w, 400, wrongStep)
		return
	}
	stream, err := a.subscribe(r.Context(), address(me.Person.ID, "dm."+id), address(id, "dm."+me.Person.ID))
	if err != nil {
		writeErr(w, 503, err)
		return
	}
	defer stream.Close()
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-store")
	notify := func() { fmt.Fprint(w, "data: update\n\n"); http.NewResponseController(w).Flush() }
	notify()
	changes(stream, notify)
}
