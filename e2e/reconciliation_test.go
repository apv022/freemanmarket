package e2e

import (
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/apv022/freemanmarket/internal/market"
)

// Restore a private shop snapshot onto a fresh data directory. Only the
// expired case advances the persisted deadline, never the host's clock.
func TestReconciliation(t *testing.T) {
	for _, cur := range []string{"btc", "xmr"} {
		t.Run(cur, func(t *testing.T) {
			bitcoin, monero := os.Getenv("FM_BITCOIN_BIN"), os.Getenv("FM_MONERO_BIN")
			if cur == "btc" && bitcoin == "" || cur == "xmr" && monero == "" {
				t.Skip("needs isolated coin binaries")
			}
			var w wallet
			if cur == "btc" {
				w = startBTC(t, bitcoin)
			} else {
				x := startXMR(t, monero).(*xmrNet)
				// This local disposable fixture replaces the seller wallet with an
				// incoming-only wallet. No secret goes to the market process.
				rpc := func(method string, params any) map[string]any {
					return xmrCall(t, x.shopRPC, "/json_rpc", method, params)
				}
				view := rpc("query_key", map[string]string{"key_type": "view_key"})["key"]
				rpc("close_wallet", map[string]any{})
				rpc("generate_from_keys", map[string]any{"filename": "watch", "address": x.shop, "viewkey": view, "restore_height": 0, "password": ""})
				if rpc("get_address", map[string]any{})["address"] != x.shop {
					t.Fatal("wrong restored wallet")
				}
				w = x
			}
			cfg := w.config()
			p := NewPeer(t, "Fixture")
			p.Call("PUT", "/api/settings/payments/"+cur, cfg, nil)
			var l struct {
				ID  string
				Rev uint64
			}
			p.Call("POST", "/api/listings", map[string]string{"title": "Desk", "condition": "good", "price": "50", "area": "Surrey", "category": "home"}, &l)
			var o market.Order
			guest := func(action string, version uint64, want int) {
				t.Helper()
				body := asJSON(t, map[string]any{"Item": l.ID, "Revision": l.Rev, "Text": "fictional chat", "Action": action, "Version": version})
				req, _ := http.NewRequest("POST", fmt.Sprintf("http://127.0.0.1:%d/order", p.ShopPort), strings.NewReader(body))
				req.Header.Set("Authorization", "Bearer "+strings.Repeat("b", 64))
				res, err := http.DefaultClient.Do(req)
				if err != nil {
					t.Fatal(err)
				}
				defer res.Body.Close()
				if res.StatusCode != want {
					t.Fatalf("%s got %d want %d", action, res.StatusCode, want)
				}
				if want == 200 {
					if err := json.NewDecoder(res.Body).Decode(&o); err != nil {
						t.Fatal(err)
					}
				}
			}
			owner := func(action string, want int) {
				t.Helper()
				p.Call("POST", "/api/shop", map[string]any{"ID": o.ID, "Action": action, "Version": o.Version, "Currency": cur, "Amount": "0.25"}, &o, want)
			}
			guest("ask", 0, 200)
			guest("ask", 0, 409)
			guest("accept", 1, 409)
			guest("receive", 1, 409)
			owner("accept", 200)
			guest("inspect", o.Version, 200)
			owner("quote", 200)
			addr := cfg["address"].(string)
			p.Stop()
			snapshot := p.Data
			backup := o
			restore := func(expire bool) {
				p.Stop()
				p.Data = t.TempDir()
				for _, file := range []string{"state.json", "identity.json"} {
					raw, err := os.ReadFile(filepath.Join(snapshot, file))
					if err != nil {
						t.Fatal(err)
					}
					if expire && file == "state.json" {
						var s market.State
						decode(t, string(raw), &s)
						s.Orders[o.ID].Invoice.Due = 1
						raw, err = json.Marshal(s)
						if err != nil {
							t.Fatal(err)
						}
					}
					if err := os.WriteFile(filepath.Join(p.Data, file), raw, 0600); err != nil {
						t.Fatal(err)
					}
				}
				o = backup
				p.Start()
			}
			check := func(want string) {
				t.Helper()
				owner("check", 200)
				if o.Invoice.Status != want {
					t.Fatalf("observed %s want %s", o.Invoice.Status, want)
				}
			}
			restore(false)
			w.pay(t, addr, "0.10")
			w.mine(t, 1)
			check("partial, review amount")
			owner("handoff", 409)
			w.pay(t, addr, "0.15")
			w.mine(t, 12)
			check("depth reached")
			restore(true)
			check("expired, review")
			owner("handoff", 409)
			restore(false)
			check("depth reached")
			switch x := w.(type) {
			case *btcNet:
				block := x.cli(t, "getblockhash", "103")
				x.cli(t, "invalidateblock", block)
				check("reversed, review")
				owner("handoff", 409)
				x.cli(t, "reconsiderblock", block)
			case *xmrNet:
				res, err := http.Post(fmt.Sprintf("http://127.0.0.1:%d/pop_blocks", x.daemon), "application/json", strings.NewReader(`{"nblocks":12}`))
				if err != nil {
					t.Fatal(err)
				}
				var popped struct {
					Status string
					Height int
				}
				if err := json.NewDecoder(res.Body).Decode(&popped); err != nil || popped.Status != "OK" {
					t.Fatal("regtest rollback failed")
				}
				res.Body.Close()
				w.mine(t, 1)
				check("reversed, review")
				owner("handoff", 409)
				w.mine(t, 12)
			}
			restore(false)
			w.pay(t, addr, "0.25")
			w.mine(t, 12)
			check("extra payment, review")
			owner("handoff", 409)
		})
	}
}
