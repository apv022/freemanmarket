package e2e

import (
	"bufio"
	"bytes"
	"fmt"
	"os"
	"os/exec"
	"testing"
)

// TestShopBrowser keeps wallet control outside the shop. The browser can
// signal one fixed practice payment but cannot select the destination or sum.
func TestShopBrowser(t *testing.T) {
	if os.Getenv("FM_BROWSER") != "1" {
		t.Skip("set FM_BROWSER=1 after npm ci in e2e/ui")
	}
	for _, cur := range []string{"btc", "xmr"} {
		for _, mode := range []string{"pickup", "ship", "import"} {
			t.Run(cur+"/"+mode, func(t *testing.T) {
				p := NewPeer(t, "Fern")
				var w wallet
				if cur == "btc" {
					w = startBTC(t, os.Getenv("FM_BITCOIN_BIN"))
				} else {
					w = startXMR(t, os.Getenv("FM_MONERO_BIN"))
				}
				cfg := w.config()
				cmd := exec.Command("node", "ui/shop.js", p.UI, fmt.Sprintf("http://127.0.0.1:%d", p.ShopPort), cur, mode)
				cmd.Env = append(os.Environ(), "FM_PRACTICE_ADDRESS="+cfg["address"].(string), "FM_PRACTICE_SOCKET="+cfg["verifier"].(map[string]any)["socket"].(string))
				stdin, _ := cmd.StdinPipe()
				stdout, _ := cmd.StdoutPipe()
				var stderr bytes.Buffer
				cmd.Stderr = &stderr
				if err := cmd.Start(); err != nil {
					t.Fatal(err)
				}
				defer cmd.Process.Kill()
				scan := bufio.NewScanner(stdout)
				paid, done := false, false
				for scan.Scan() {
					switch scan.Text() {
					case "pay":
						if paid {
							t.Fatal("second payment requested")
						}
						w.pay(t, cfg["address"].(string), "0.25")
						w.mine(t, 12)
						paid = true
						p.Restart()
						fmt.Fprintln(stdin, "restart")
					case "complete":
						done = true
					default:
						t.Fatal("unexpected browser output")
					}
				}
				if err := cmd.Wait(); err != nil || !done || !paid {
					t.Fatalf("browser failed %v %s", err, stderr.String())
				}
			})
		}
	}
}
