package e2e

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// Only the fixture uses the disposable daemon's admin interface, to perform
// the actions the owner normally performs in Sol's Devices and People screens.
type solFixture struct {
	t              *testing.T
	dir            string
	proc           *exec.Cmd
	person, device string
}

func (s *solFixture) cmd(args ...string) *exec.Cmd {
	c := exec.Command(os.Getenv("FM_SOL_BIN"), args...)
	c.Env = append(os.Environ(), "HOME="+s.dir, "SOL_DIR="+s.dir, "XDG_DATA_HOME="+s.dir, "SOL_NOTIFY=off")
	return c
}
func newSol(t *testing.T, name string, join bool) *solFixture {
	s := &solFixture{t: t, dir: t.TempDir()}
	args := []string{"init", "--device", name, "--transport", "clearnet", "--listen", "127.0.0.1:0", "--ui", fmt.Sprintf("127.0.0.1:%d", freePort(t)), "--files", filepath.Join(s.dir, "files")}
	if join {
		args = append(args, "--join")
	} else {
		args = append(args, "--name", name)
	}
	if err := s.cmd(args...).Run(); err != nil {
		t.Fatal("init", err)
	}
	s.start()
	t.Cleanup(s.stop)
	return s
}
func (s *solFixture) start() {
	s.proc = s.cmd("run")
	if err := s.proc.Start(); err != nil {
		s.t.Fatal(err)
	}
	Eventually(s.t, "Sol ready", func() bool { return s.cmd("status", "--json").Run() == nil })
}
func (s *solFixture) stop() {
	if s.proc != nil {
		s.proc.Process.Signal(os.Interrupt)
		s.proc.Wait()
		s.proc = nil
	}
}
func (s *solFixture) admin(method, path string, body any, out any) {
	file := func(name string) string {
		b, err := os.ReadFile(filepath.Join(s.dir, name))
		if err != nil {
			s.t.Fatal(err)
		}
		return strings.TrimSpace(string(b))
	}
	socket := strings.TrimPrefix(file("api.url"), "unix://")
	client := http.Client{Timeout: 15 * time.Second, Transport: &http.Transport{DisableKeepAlives: true, DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, "unix", socket)
	}}}
	b, _ := json.Marshal(body)
	r, _ := http.NewRequest(method, "http://localhost/admin/v1/"+path, bytes.NewReader(b))
	r.Header.Set("Authorization", "Bearer "+file("admin.token"))
	r.Header.Set("Content-Type", "application/json")
	resp, err := client.Do(r)
	if err != nil {
		s.t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode/100 != 2 {
		s.t.Fatal(path, resp.StatusCode)
	}
	if out != nil && json.NewDecoder(resp.Body).Decode(out) != nil {
		s.t.Fatal("admin reply")
	}
}
func (s *solFixture) pair(other *solFixture, join bool) {
	var invite struct{ Link string }
	s.admin("POST", "invite", map[string]bool{"join": join}, &invite)
	other.admin("POST", "pair", invite, nil)
}
func (s *solFixture) connect() string {
	c := s.cmd("app", "connect")
	c.Stdin = strings.NewReader(`{"manifest":{"id":"freemanmarket","name":"Freeman Market","version":"0.2.0","scopes":["feeds","people","inbox"],"runs_on":["any"]},"package":"org.freemanmarket.test","cert":"0000000000000000000000000000000000000000000000000000000000000000"}`)
	b, err := c.Output()
	if err != nil {
		s.t.Fatal("connect", err)
	}
	var app struct{ API, Token string }
	json.Unmarshal(b, &app)
	r, _ := http.NewRequest("GET", app.API+"/v1/whoami", nil)
	r.Header.Set("Authorization", "Bearer "+app.Token)
	resp, err := http.DefaultClient.Do(r)
	if err != nil {
		s.t.Fatal("profile")
	}
	defer resp.Body.Close()
	var me struct{ Person, Device struct{ ID string } }
	if json.NewDecoder(resp.Body).Decode(&me) != nil || me.Device.ID == "" || me.Person.ID == "" {
		s.t.Fatal("identity")
	}
	s.person, s.device = me.Person.ID, me.Device.ID
	file := filepath.Join(s.dir, "market.json")
	if os.WriteFile(file, b, 0600) != nil {
		s.t.Fatal("registration")
	}
	return file
}
func TestAnchor(t *testing.T) {
	if os.Getenv("FM_SOL_BIN") == "" {
		t.Skip("set FM_SOL_BIN")
	}
	host, phone, friend := newSol(t, "Studio", false), newSol(t, "Pocket", true), newSol(t, "Neighbor", false)
	hf := host.connect()
	host.admin("PATCH", "devices/"+host.device, map[string]bool{"anchor": true}, nil)
	host.pair(phone, true)
	host.pair(friend, false)
	pf, ff := phone.connect(), friend.connect()
	h, p, f := host.market(hf), phone.market(pf), friend.market(ff)
	var status struct{ Anchor bool }
	h.Call("GET", "/api/sol", nil, &status)
	if !status.Anchor {
		t.Fatal("Sol Anchor disabled")
	}
	chat := "/api/sol/chat/"
	send := func(peer *Peer, to, text string) { peer.Call("POST", chat+to, map[string]string{"Text": text}, nil) }
	receive := func(peer *Peer, from, text string, mine bool) {
		Eventually(t, "contact message "+peer.UI, func() bool {
			var messages []struct {
				Mine bool
				Text string
			}
			peer.Call("GET", chat+from, nil, &messages)
			for _, m := range messages {
				if m.Mine == mine && m.Text == text {
					return true
				}
			}
			return false
		})
	}
	h.Call("GET", chat+host.person, nil, nil, 403)
	send(h, friend.person, "<desk>")
	receive(f, host.person, "<desk>", false)
	receive(p, friend.person, "<desk>", true)
	send(f, host.person, "Ready")
	receive(p, friend.person, "Ready", false)
	browser := func(args ...string) {
		if b, err := exec.Command("node", append([]string{"ui/anchor.js"}, args...)...).CombinedOutput(); err != nil {
			t.Fatalf("%v %s", err, b)
		}
	}
	if os.Getenv("FM_BROWSER") == "1" {
		browser("messages", p.UI, f.UI)
	}
	p.Stop()
	phone.stop()
	h.SolOrders = host.device
	h.Restart()
	p.SolOrders = host.device
	h.Call("POST", "/api/listings", map[string]string{"title": "Oak desk", "category": "home", "price": "50", "price_unit": "CAD", "area": "Surrey", "condition": "good"}, nil)
	var export struct {
		Own []json.RawMessage
		URL string
	}
	h.Call("GET", "/api/board", nil, &export)
	first, second := NewPeer(t, "School"), NewPeer(t, "City")
	for _, curator := range []*Peer{first, second} {
		curator.Call("POST", "/api/board", map[string]any{"Action": "add", "Offer": export.Own[0], "Link": export.URL}, nil)
	}
	first.Stop()
	if os.Getenv("FM_BROWSER") == "1" {
		browser("stranger", fmt.Sprintf("http://127.0.0.1:%d", second.ShopPort))
	}
	if os.Getenv("FM_BROWSER") != "1" {
		var item struct {
			ID  string
			Rev uint64
		}
		json.Unmarshal(export.Own[0], &item)
		body := asJSON(t, map[string]any{"Item": item.ID, "Revision": item.Rev, "Action": "ask", "Text": "Can I see the desk?"})
		req, _ := http.NewRequest("POST", export.URL+"/order", strings.NewReader(body))
		req.Header.Set("Authorization", "Bearer "+strings.Repeat("d", 64))
		res, err := http.DefaultClient.Do(req)
		if err != nil || res.StatusCode != 200 {
			t.Fatal("guest request")
		}
		res.Body.Close()
	}
	phone.start()
	p.SolFile = phone.connect()
	p.Start()
	receive(p, friend.person, "Ready", false)
	path := "/api/sol/orders"
	type row struct {
		ID, State, Result string
		Version           int
		Chat              []struct{ Text string }
	}
	wait := func(v int, state string) row {
		var data struct{ Rows []row }
		Eventually(t, "device order "+state, func() bool {
			p.Call("GET", path, nil, &data)
			return len(data.Rows) == 1 && data.Rows[0].Version == v && data.Rows[0].State == state
		})
		return data.Rows[0]
	}
	initial := wait(1, "requested")
	if initial.Chat[0].Text != "Can I see the desk?" {
		t.Fatal("chat missing")
	}
	f.Call("GET", path, nil, nil, 409)
	var app struct{ API, Token string }
	raw, err := os.ReadFile(ff)
	if err != nil || json.Unmarshal(raw, &app) != nil {
		t.Fatal("contact connection")
	}
	for _, feed := range []string{"orders.", "requests."} {
		req, _ := http.NewRequest("GET", app.API+"/v1/feeds/"+host.person+"/freemanmarket/"+feed+host.device, nil)
		req.Header.Set("Authorization", "Bearer "+app.Token)
		resp, err := http.DefaultClient.Do(req)
		if err != nil || resp.StatusCode != 403 {
			t.Fatal("private order history readable by contact")
		}
		resp.Body.Close()
	}
	p.Call("POST", path, map[string]any{"Action": "handoff", "ID": initial.ID, "Version": 1}, nil, 409)
	accept := map[string]any{"Action": "accept", "ID": initial.ID, "Version": 1}
	if os.Getenv("FM_BROWSER") == "1" {
		browser("orders", p.UI)
	} else {
		p.Call("POST", path, accept, nil)
	}
	wait(2, "accepted")
	p.Call("POST", path, accept, nil, 409)
	h.Stop()
	p.Call("POST", path, map[string]any{"Action": "message", "Text": "At noon", "ID": initial.ID, "Version": 2}, nil)
	h.Start()
	reply := wait(3, "accepted")
	if len(reply.Chat) != 2 || reply.Chat[1].Text != "At noon" {
		t.Fatal("offline replay")
	}
	h.Restart()
	h.Call("POST", "/api/shop", map[string]any{"Action": "dispute", "ID": initial.ID, "Version": 3}, nil)
	wait(4, "disputed")
	if host.person != phone.person || host.person == friend.person {
		t.Fatal("pairing")
	}
}

func (s *solFixture) market(file string) *Peer {
	t := s.t
	p := &Peer{t: t, Name: "Practice", Data: t.TempDir(), UIPort: freePort(t), P2PPort: freePort(t), ShopPort: freePort(t), SolFile: file}
	p.Start()
	t.Cleanup(p.Stop)
	return p
}
