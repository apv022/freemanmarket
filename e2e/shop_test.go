package e2e

import (
	"bufio"
	"bytes"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
)

// TestShopBrowser keeps wallet control outside the shop. The browser can
// signal one fixed practice payment but cannot select the destination or sum.
func TestShopBrowser(t *testing.T) {
	if os.Getenv("FM_BROWSER") != "1" {
		t.Skip("set FM_BROWSER=1 after npm ci in e2e/ui")
	}
	for _, cur := range []string{"btc", "xmr"} {
		modes := []string{"pickup", "ship", "import"}
		if cur == "btc" {
			modes = append(modes, "return")
		}
		for _, mode := range modes {
			t.Run(cur+"/"+mode, func(t *testing.T) {
				p := NewPeer(t, "Fern")
				curator := NewPeer(t, "Neighborhood")
				var companion *Peer
				if mode == "ship" && cur == "btc" && os.Getenv("FM_SOL_BIN") != "" {
					host, phone := newSol(t, "Always on", false), newSol(t, "Companion", true)
					p.SolFile = host.connect()
					host.admin("PATCH", "devices/"+host.device, map[string]bool{"anchor": true}, nil)
					host.pair(phone, true)
					p.SolOrders = host.device
					p.Restart()
					companion = phone.market(phone.connect())
					companion.SolOrders = host.device
					companion.Restart()
				}
				var w wallet
				if cur == "btc" {
					w = startBTC(t, os.Getenv("FM_BITCOIN_BIN"))
				} else {
					w = startXMR(t, os.Getenv("FM_MONERO_BIN"))
				}
				cfg := w.config()
				cmd := exec.Command("node", "ui/shop.js", p.UI, fmt.Sprintf("http://127.0.0.1:%d", p.ShopPort), cur, mode, curator.UI, fmt.Sprintf("http://127.0.0.1:%d", curator.ShopPort))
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
				paid, done, refunded := false, false, false
				for scan.Scan() {
					switch scan.Text() {
					case "pay":
						if paid {
							t.Fatal("second payment requested")
						}
						w.pay(t, cfg["address"].(string), "0.25")
						w.mine(t, 12)
						paid = true
						// Move an offline backup to a clean data directory, retaining
						// the origin used by the guest and any encrypted label key.
						p.Stop()
						restored := filepath.Join(t.TempDir(), "restored")
						run(t, "cp", "-a", p.Data, restored)
						p.Data = restored
						p.Start()
						fmt.Fprintln(stdin, "restart")
					case "refund":
						if mode != "return" || !paid || refunded {
							t.Fatal("invalid separate refund")
						}
						core := w.(*btcNet)
						// Supply the fee independently of the invoice and read the
						// buyer's receipt before permitting the UI acknowledgment.
						fee := core.cli(t, "-rpcwallet=shop", "getnewaddress")
						core.pay(t, fee, "0.01")
						core.mine(t, 1)
						back := core.cli(t, "-rpcwallet=buyer", "getnewaddress")
						core.cli(t, "-rpcwallet=shop", "sendtoaddress", back, "0.25")
						core.mine(t, 3)
						if core.cli(t, "-rpcwallet=buyer", "getreceivedbyaddress", back, "3") != "0.25000000" {
							t.Fatal("missing return transfer")
						}
						refunded = true
						p.Restart()
						fmt.Fprintln(stdin, "returned")
					case "complete":
						done = true
					default:
						t.Fatal("unexpected browser output")
					}
				}
				if err := cmd.Wait(); err != nil || !done || !paid || (mode == "return") != refunded {
					t.Fatalf("browser failed %v %s", err, stderr.String())
				}
				if companion != nil {
					Eventually(t, "receipt and rating replicated", func() bool {
						var out struct {
							Rows []struct {
								State, Payment string
								Stars          int
							}
						}
						companion.Call("GET", "/api/sol/orders", nil, &out)
						return len(out.Rows) == 1 && out.Rows[0].State == "complete" && out.Rows[0].Payment == "depth reached" && out.Rows[0].Stars == 5
					})
				}
				p.Stop()
				for _, s := range []string{"Practice address 8311", "Practice-123", "noon", cfg["address"].(string)} {
					if bytes.Contains(p.log.Bytes(), []byte(s)) {
						t.Fatal("private fields in log")
					}
				}
			})
		}
	}
}
