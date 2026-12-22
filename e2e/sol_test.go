package e2e

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"
)

// TestSolExternal starts the upstream binary on isolated loopback ports.
// Registration and fixture identity are disposable. Do not use a real profile.
func TestSolExternal(t *testing.T) {
	bin := os.Getenv("FM_SOL_BIN")
	if bin == "" {
		t.Skip("set FM_SOL_BIN to the local Sol binary")
	}
	root := t.TempDir()
	dir := filepath.Join(root, "test")
	command := func(args ...string) *exec.Cmd {
		cmd := exec.Command(bin, append(args, "--dir", dir)...)
		cmd.Env = append(os.Environ(), "HOME="+root, "SOL_DIR="+dir, "XDG_DATA_HOME="+root)
		return cmd
	}
	if err := command("init", "--name", "Practice", "--device", "Fixture", "--transport", "clearnet", "--listen", "127.0.0.1:0", "--ui", fmt.Sprintf("127.0.0.1:%d", freePort(t)), "--files", filepath.Join(root, "files")).Run(); err != nil {
		t.Fatal(err)
	}
	daemon := command("run")
	if err := daemon.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { daemon.Process.Signal(os.Interrupt); daemon.Wait() }()
	req := []byte(`{"manifest":{"id":"freemanmarket","name":"Freeman Market","version":"0.2.0","scopes":["feeds","people","inbox"],"runs_on":["any"]},"package":"org.freemanmarket.test","cert":"0000000000000000000000000000000000000000000000000000000000000000"}`)
	var body []byte
	Eventually(t, "external app connected", func() bool {
		c := command("app", "connect")
		c.Stdin = bytes.NewReader(req)
		var err error
		body, err = c.Output()
		return err == nil
	})
	file := filepath.Join(root, "connection.json")
	if err := os.WriteFile(file, body, 0600); err != nil {
		t.Fatal(err)
	}
	p := &Peer{t: t, Name: "Market", Data: t.TempDir(), UIPort: freePort(t), P2PPort: freePort(t), ShopPort: freePort(t), SolFile: file}
	p.Start()
	defer p.Stop()
	var status struct {
		Connected bool
		Person    string
	}
	p.Call("GET", "/api/sol", nil, &status)
	if !status.Connected || status.Person != "Practice" {
		t.Fatal("owner not connected")
	}
	var listing struct{ ID string }
	p.Call("POST", "/api/listings", map[string]string{"title": "Demo desk", "category": "home", "price": "1", "condition": "good", "area": "Surrey"}, &listing)
	var ack struct{ Saved, Notice bool }
	p.Call("POST", "/api/sol", map[string]string{"ID": listing.ID}, &ack)
	if !ack.Saved || !ack.Notice {
		t.Fatal("sync or notice failed")
	}
	var app struct{ API, Token string }
	decode(t, string(body), &app)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	var me struct{ Person struct{ ID string } }
	who, _ := http.NewRequestWithContext(ctx, "GET", app.API+"/v1/whoami", nil)
	who.Header.Set("Authorization", "Bearer "+app.Token)
	profile, err := http.DefaultClient.Do(who)
	if err != nil {
		t.Fatal("reading person")
	}
	if err := json.NewDecoder(profile.Body).Decode(&me); err != nil {
		t.Fatal("invalid person")
	}
	profile.Body.Close()
	r, _ := http.NewRequestWithContext(ctx, "GET", app.API+"/v1/feeds/"+me.Person.ID+"/freemanmarket/catalog", nil)
	r.Header.Set("Authorization", "Bearer "+app.Token)
	res, err := http.DefaultClient.Do(r)
	if err != nil {
		t.Fatal("read feed")
	}
	defer res.Body.Close()
	raw, _ := io.ReadAll(res.Body)
	if !json.Valid(raw) || !bytes.Contains(raw, []byte("Demo desk")) || bytes.Contains(raw, []byte(app.Token)) {
		t.Fatal("wrong feed")
	}
}
