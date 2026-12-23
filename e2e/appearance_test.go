package e2e

import (
	"fmt"
	"os"
	"os/exec"
	"testing"
)

func TestAppearance(t *testing.T) {
	if os.Getenv("FM_BROWSER") != "1" {
		t.Skip("set FM_BROWSER=1 after npm ci in e2e/ui")
	}
	p := NewPeer(t, "Studio")
	shop := fmt.Sprintf("http://127.0.0.1:%d", p.ShopPort)
	if out, err := exec.Command("node", "ui/appearance.js", p.UI, shop).CombinedOutput(); err != nil {
		t.Fatalf("browser: %v\n%s", err, out)
	}
}
