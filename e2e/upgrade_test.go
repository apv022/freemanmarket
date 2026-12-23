package e2e

import (
	"bytes"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
)

// The full check uses the exact previous release candidate and never touches
// a developer's checkout or profile. Only the copies are opened on upgrade.
func TestPilotRestore(t *testing.T) {
	if os.Getenv("FM_BROWSER") != "1" {
		t.Skip("requires Chromium and pilot history")
	}
	dir := t.TempDir()
	pilot := filepath.Join(dir, "pilot")
	run(t, "git", "-C", "..", "archive", "--format=tar", "--output", pilot+".tar", "0656c88c9aebec24271bf01efc0fb7f6b3019a02")
	run(t, "tar", "xf", pilot+".tar", "-C", dir)
	run(t, "go", "build", "-C", dir, "-buildvcs=false", "-mod=readonly", "-o", pilot, "./cmd/freemanmarket")
	original := t.TempDir()
	p := &Peer{t: t, Data: original, Name: "Student", UIPort: freePort(t), P2PPort: freePort(t), ShopPort: freePort(t)}
	p.startBinary(pilot)
	t.Cleanup(p.Stop)
	p.Call("POST", "/api/listings", map[string]string{"title": "Pilot desk", "condition": "good", "price": "20", "area": "Surrey", "category": "home"}, nil)
	pub := p.Pub
	p.Stop()
	backup := filepath.Join(t.TempDir(), "backup")
	run(t, "cp", "-a", original, backup)
	p.Data = filepath.Join(t.TempDir(), "restore")
	run(t, "cp", "-a", backup, p.Data)
	p.Start()
	if p.Pub != pub || len(p.Listings("Pilot")) != 1 {
		t.Fatal("pilot identity or offer lost")
	}
	if out, err := exec.Command("node", "ui/anchor.js", "upgrade", fmt.Sprintf("http://127.0.0.1:%d/", p.ShopPort), p.UI).CombinedOutput(); err != nil {
		t.Fatalf("%v %s", err, out)
	}
	p.Stop()
	again := filepath.Join(t.TempDir(), "second")
	run(t, "cp", "-a", p.Data, again)
	p.Data = again
	p.Start()
	var orders struct{ Orders []struct{ State string } }
	p.Call("GET", "/api/shop", nil, &orders)
	if p.Pub != pub || len(orders.Orders) != 1 || orders.Orders[0].State != "canceled" || len(p.Listings("Pilot")) != 1 {
		t.Fatal("inspection outcome or stock lost")
	}
	for _, name := range []string{"state.json", "identity.json"} {
		a, e := os.ReadFile(filepath.Join(original, name))
		b, f := os.ReadFile(filepath.Join(backup, name))
		if e != nil || f != nil || !bytes.Equal(a, b) {
			t.Fatal("pilot backup changed")
		}
	}
}
