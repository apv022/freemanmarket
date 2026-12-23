package market

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"time"
)

// The external app registration stays in its owner's file. Do not pass
// tokens to the browser or make public calls through the Sol app API.
type solApp struct{ ID, API, Token string }

var solUnavailable = errors.New("check that Sol is running and Freeman Market is connected")

func (n *Node) connectedSol() (*solApp, error) {
	a := new(solApp)
	info, err := os.Stat(n.cfg.SolConnection)
	if err != nil || !info.Mode().IsRegular() || info.Mode().Perm()&0077 != 0 || info.Size() > 16384 {
		return nil, solUnavailable
	}
	b, err := os.ReadFile(n.cfg.SolConnection)
	if err != nil || json.Unmarshal(b, a) != nil || a.ID != "freemanmarket" || a.Token == "" || !localRPC(a.API) {
		return nil, solUnavailable
	}
	return a, nil
}
func (a *solApp) call(ctx context.Context, path string, in, out any) error {
	method := "GET"
	var body io.Reader
	if in != nil {
		b, err := json.Marshal(in)
		if err != nil {
			return err
		}
		method = "POST"
		body = bytes.NewReader(b)
	}
	req, err := http.NewRequestWithContext(ctx, method, a.API+"/v1/"+path, body)
	if err != nil {
		return solUnavailable
	}
	req.Header.Set("Authorization", "Bearer "+a.Token)
	req.Header.Set("Content-Type", "application/json")
	client := &http.Client{Timeout: 5 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	resp, err := client.Do(req)
	if err != nil {
		return solUnavailable
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return solUnavailable
	}
	if out != nil && json.NewDecoder(io.LimitReader(resp.Body, 2<<20)).Decode(out) != nil {
		return solUnavailable
	}
	return nil
}
func (n *Node) solStatus(w http.ResponseWriter, r *http.Request) {
	if n.cfg.SolConnection == "" {
		writeJSON(w, 200, map[string]any{"connected": false})
		return
	}
	a, err := n.connectedSol()
	var me struct {
		Person struct{ Name string }
		Device struct {
			ID, Name string
			Anchor   bool
		}
		App struct{ ID string }
	}
	var people []struct{ Online bool }
	if err != nil || a.call(r.Context(), "whoami", nil, &me) != nil || me.App.ID != "freemanmarket" || a.call(r.Context(), "people", nil, &people) != nil {
		writeErr(w, 503, solUnavailable)
		return
	}
	writeJSON(w, 200, map[string]any{"orders": n.cfg.SolOrders != "", "deviceID": me.Device.ID, "connected": true, "person": me.Person.Name, "device": me.Device.Name, "anchor": me.Device.Anchor, "contacts": len(people)})
}
func (n *Node) solSync(w http.ResponseWriter, r *http.Request) {
	a, err := n.connectedSol()
	if err != nil {
		writeErr(w, 503, err)
		return
	}
	var in struct{ ID string }
	if readJSON(r, &in) != nil || !idRe.MatchString(in.ID) {
		writeErr(w, 400, wrongStep)
		return
	}
	var d *Doc
	n.store.View(func(s *State) { d, _ = s.listing(n.Pub(), in.ID) })
	if d == nil {
		writeErr(w, 404, errNotFound)
		return
	}
	if a.call(r.Context(), "feeds/catalog/append", map[string]any{"body": d}, nil) != nil {
		writeErr(w, 503, solUnavailable)
		return
	}
	notice := map[string]string{"kind": "notice", "title": "Freeman Market", "body": "A catalog revision was saved to your devices.", "to": "self"}
	sent := a.call(r.Context(), "inbox", notice, nil) == nil
	writeJSON(w, 200, map[string]bool{"saved": true, "notice": sent})
}
