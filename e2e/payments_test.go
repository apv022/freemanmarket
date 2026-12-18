package e2e

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

// TestPayments exercises payment requests against real local test networks: Bitcoin Core
// regtest, Monero regtest and a Raynits regtest node. The buyer pays from their own wallet
// (driven here by each project's own command-line tool or RPC); Freeman Market only issues
// the request and, for the seller, reads the seller's wallet.
//
// It needs the node binaries; it skips otherwise:
//
//	FM_BITCOIN_BIN=/path/with/bitcoind+bitcoin-cli
//	FM_MONERO_BIN=/path/with/monerod+monero-wallet-rpc
//	FM_RAYNITS_BIN=/path/with/raynitsd+raynits-wallet+raynits-cli
func TestPayments(t *testing.T) {
	nets := map[string]string{"btc": os.Getenv("FM_BITCOIN_BIN"), "xmr": os.Getenv("FM_MONERO_BIN"), "rayn": os.Getenv("FM_RAYNITS_BIN")}
	have := false
	for _, v := range nets {
		have = have || v != ""
	}
	if !have {
		t.Skip("set FM_BITCOIN_BIN, FM_MONERO_BIN and/or FM_RAYNITS_BIN to run against local test networks")
	}
	alice := NewPeer(t, "Alice")
	bob := NewPeer(t, "Bob")
	bob.Call("POST", "/api/peers", map[string]string{"invite": alice.Invite}, nil)

	// accepting a currency needs it turned on first, with a test-network address
	alice.Call("POST", "/api/listings", map[string]any{"title": "x", "category": "other", "condition": "good", "price": "1", "price_unit": "BTC", "area": "y", "accepts": []string{"btc"}}, nil, 400)
	alice.Call("PUT", "/api/settings/payments/btc", map[string]any{"enabled": true, "network": "regtest", "address": "bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq"}, nil, 400) // mainnet refused
	alice.Call("PUT", "/api/settings/payments/btc", map[string]any{"enabled": true, "network": "main", "address": "bcrt1q7wtmr09y4l04nwwpr7zpkmhg5upejxjrj7ts6n"}, nil, 400)

	for _, cur := range []string{"btc", "xmr", "rayn"} {
		if nets[cur] == "" {
			t.Logf("%s: skipped (no binaries)", cur)
			continue
		}
		t.Run(cur, func(t *testing.T) {
			alice, bob := alice.With(t), bob.With(t)
			var w wallet
			switch cur {
			case "btc":
				w = startBTC(t, nets[cur])
			case "xmr":
				w = startXMR(t, nets[cur])
			case "rayn":
				w = startRayn(t, nets[cur])
			}
			cfg := w.config()
			alice.Call("PUT", "/api/settings/payments/"+cur, cfg, nil)
			var l struct{ ID string }
			alice.Call("POST", "/api/listings", map[string]any{"title": "Item paid in " + cur, "category": "other", "condition": "good",
				"price": "0.5", "price_unit": strings.ToUpper(cur), "area": "Surrey", "accepts": []string{cur}}, &l)
			Eventually(t, "Bob sees the listing", func() bool { return bob.Find(alice.Pub, l.ID) != nil })
			if a := bob.Find(alice.Pub, l.ID).Accepts; len(a) != 1 || a[0] != cur {
				t.Fatalf("accepts: %v", a)
			}
			var th struct{ Key string }
			bob.Call("POST", "/api/threads", map[string]string{"seller": alice.Pub, "listing": l.ID, "text": "I'd like it"}, &th)
			Eventually(t, "inquiry arrives", func() bool { return alice.HasThread(th.Key) })
			// no payment request before a reservation
			alice.Call("POST", "/api/threads/"+th.Key+"/pay", map[string]string{"currency": cur, "amount": "0.5"}, nil, 400)
			alice.Call("POST", "/api/threads/"+th.Key+"/reserve", map[string]any{}, nil)

			var pr struct {
				PayID string `json:"pay_id"`
			}
			alice.Call("POST", "/api/threads/"+th.Key+"/pay", map[string]string{"currency": cur, "amount": "0.5"}, &pr)
			var p Pay
			Eventually(t, "Bob receives the payment request", func() bool {
				for _, x := range bob.Thread(th.Key).PayList {
					if x.ID == pr.PayID {
						p = x
						return true
					}
				}
				return false
			})
			t.Logf("%s request: %s %s to %.24s… state=%s", cur, p.AmountText, strings.ToUpper(cur), p.Address, p.State)
			if p.State != "requested" || p.Network != "regtest" || !strings.HasPrefix(p.AmountText, "0.5") || p.AmountText == "0.5" {
				t.Fatalf("request: %+v", p)
			}
			scheme := map[string]string{"btc": "bitcoin:", "xmr": "monero:", "rayn": "raynits:"}[cur]
			if !strings.HasPrefix(p.URI, scheme+p.Address+"?") || !strings.Contains(p.URI, p.AmountText) {
				t.Fatalf("uri: %s", p.URI)
			}

			// the buyer claiming to have paid is recorded but is not proof
			bob.Call("POST", "/api/threads/"+th.Key+"/pay/"+p.ID+"/sent", map[string]string{"txid": "not-a-real-tx"}, nil)
			Eventually(t, "seller sees the buyer's claim", func() bool { return payState(alice, th.Key, p.ID) == "buyer_reported" })
			var cr map[string]any
			lastCR := ""
			alice.Call("POST", "/api/threads/"+th.Key+"/pay/"+p.ID+"/check", map[string]any{}, &cr)
			if cr["found"] != false || payState(alice, th.Key, p.ID) != "buyer_reported" {
				t.Fatalf("claim without payment was treated as paid: %v", cr)
			}
			// a buyer can't mark their own payment received or confirmed
			bob.Call("POST", "/api/threads/"+th.Key+"/pay/"+p.ID+"/received", map[string]any{}, nil, 400)
			bob.Call("POST", "/api/threads/"+th.Key+"/pay/"+p.ID+"/check", map[string]any{}, nil, 404)

			// a payment of the wrong amount does not match
			w.pay(t, p.Address, "0.5")
			w.mine(t, 1)
			alice.Call("POST", "/api/threads/"+th.Key+"/pay/"+p.ID+"/check", map[string]any{}, &cr)
			if cr["found"] != false {
				t.Fatalf("wrong amount matched: %v", cr)
			}

			// the buyer pays the exact amount from their own wallet
			w.pay(t, p.Address, p.AmountText)
			if cur != "rayn" { // Bitcoin and Monero show unconfirmed payments; Raynits wallets see mined ones only
				Eventually(t, "seller's wallet sees the unconfirmed payment", func() bool {
					alice.Call("POST", "/api/threads/"+th.Key+"/pay/"+p.ID+"/check", map[string]any{}, &cr)
					if fmt.Sprint(cr) != lastCR {
						lastCR = fmt.Sprint(cr)
						t.Logf("check: %s", lastCR)
					}
					return payState(alice, th.Key, p.ID) == "seen"
				})
				t.Logf("%s: seen with 0 confirmations", cur)
				_ = 0
			}
			w.mine(t, 1)
			if cur == "rayn" {
				Eventually(t, "seen after 1 block", func() bool {
					alice.Call("POST", "/api/threads/"+th.Key+"/pay/"+p.ID+"/check", map[string]any{}, &cr)
					if fmt.Sprint(cr) != lastCR {
						lastCR = fmt.Sprint(cr)
						t.Logf("check: %s", lastCR)
					}
					return payState(alice, th.Key, p.ID) == "seen"
				})
				t.Logf("%s: seen with 1 of 3 confirmations", cur)
			}
			w.mine(t, 3)
			Eventually(t, "seller's wallet confirms", func() bool {
				alice.Call("POST", "/api/threads/"+th.Key+"/pay/"+p.ID+"/check", map[string]any{}, &cr)
				return payState(alice, th.Key, p.ID) == "confirmed"
			})
			Eventually(t, "buyer sees confirmed", func() bool { return payState(bob, th.Key, p.ID) == "confirmed" })
			t.Logf("%s: confirmed, buyer notified", cur)

			// a second request is canceled by the buyer
			alice.Call("POST", "/api/threads/"+th.Key+"/pay", map[string]string{"currency": cur, "amount": "0.25"}, &pr)
			Eventually(t, "second request arrives", func() bool { return payState(bob, th.Key, pr.PayID) == "requested" })
			bob.Call("POST", "/api/threads/"+th.Key+"/pay/"+pr.PayID+"/cancel", map[string]any{}, nil)
			Eventually(t, "seller sees canceled", func() bool { return payState(alice, th.Key, pr.PayID) == "canceled" })

			// a request paid by hand: the seller confirms receipt themselves
			alice.Call("POST", "/api/threads/"+th.Key+"/pay", map[string]string{"currency": cur, "amount": "0.1"}, &pr)
			alice.Call("POST", "/api/threads/"+th.Key+"/pay/"+pr.PayID+"/received", map[string]any{}, nil)
			Eventually(t, "buyer sees received", func() bool { return payState(bob, th.Key, pr.PayID) == "received" })

			alice.Call("POST", "/api/threads/"+th.Key+"/sold", map[string]any{}, nil)
			Eventually(t, "sold", func() bool { l := bob.Find(alice.Pub, l.ID); return l != nil && l.Status == "sold" })
		})
	}
	// everything survives a restart
	alice.Restart()
	bob.Restart()
	var ts []Thread
	bob.Call("GET", "/api/threads", nil, &ts)
	for _, tr := range ts {
		states := []string{}
		for _, p := range tr.PayList {
			states = append(states, p.State)
		}
		t.Logf("after restart: %s reservation=%s payments=%v", tr.Title, tr.Reservation, states)
		if tr.Reservation != "sold" {
			t.Fatalf("thread %s not sold after restart", tr.Title)
		}
	}
}

func payState(p *Peer, key, id string) string {
	for _, x := range p.Thread(key).PayList {
		if x.ID == id {
			return x.State
		}
	}
	return ""
}

type wallet interface {
	config() map[string]any
	pay(t *testing.T, addr, amount string)
	mine(t *testing.T, n int)
}

func run(t *testing.T, name string, args ...string) string {
	t.Helper()
	out, err := exec.Command(name, args...).CombinedOutput()
	if err != nil {
		t.Fatalf("%s %s: %v\n%s", filepath.Base(name), strings.Join(args, " "), err, out)
	}
	return strings.TrimSpace(string(out))
}

func startDaemon(t *testing.T, logPath, name string, args ...string) {
	f, _ := os.Create(logPath)
	cmd := exec.Command(name, args...)
	cmd.Stdout, cmd.Stderr = f, f
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		cmd.Process.Signal(os.Interrupt)
		done := make(chan struct{})
		go func() { cmd.Wait(); close(done) }()
		select {
		case <-done:
		case <-time.After(20 * time.Second):
			cmd.Process.Kill()
		}
		f.Close()
	})
}

// ---- Bitcoin Core regtest ----

type btcNet struct {
	bin, dir  string
	port      int
	shop, buy string
}

func (b *btcNet) cli(t *testing.T, args ...string) string {
	return run(t, filepath.Join(b.bin, "bitcoin-cli"), append([]string{"-regtest", "-datadir=" + b.dir, fmt.Sprintf("-rpcport=%d", b.port)}, args...)...)
}

func startBTC(t *testing.T, bin string) wallet {
	b := &btcNet{bin: bin, dir: t.TempDir(), port: freePort(t)}
	startDaemon(t, filepath.Join(b.dir, "log"), filepath.Join(bin, "bitcoind"), "-regtest", "-datadir="+b.dir, fmt.Sprintf("-rpcport=%d", b.port), "-listen=0", "-server", "-fallbackfee=0.0002", "-txindex=0")
	Eventually(t, "bitcoind up", func() bool {
		_, err := exec.Command(filepath.Join(bin, "bitcoin-cli"), "-regtest", "-datadir="+b.dir, fmt.Sprintf("-rpcport=%d", b.port), "getblockcount").Output()
		return err == nil
	})
	b.cli(t, "createwallet", "shop")
	b.cli(t, "createwallet", "buyer")
	b.shop = b.cli(t, "-rpcwallet=shop", "getnewaddress")
	b.buy = b.cli(t, "-rpcwallet=buyer", "getnewaddress")
	b.cli(t, "generatetoaddress", "101", b.buy)
	return b
}

func (b *btcNet) config() map[string]any {
	return map[string]any{"enabled": true, "network": "regtest", "address": b.shop, "min_conf": 3,
		"verifier": map[string]any{"kind": "bitcoind", "url": fmt.Sprintf("http://127.0.0.1:%d/wallet/shop", b.port), "cookie_file": filepath.Join(b.dir, "regtest", ".cookie")}}
}
func (b *btcNet) pay(t *testing.T, addr, amount string) {
	b.cli(t, "-rpcwallet=buyer", "sendtoaddress", addr, amount)
}
func (b *btcNet) mine(t *testing.T, n int) { b.cli(t, "generatetoaddress", fmt.Sprint(n), b.buy) }

// ---- Monero regtest ----

type xmrNet struct {
	daemon, shopRPC, buyRPC int
	shop, buy               string
}

func xmrCall(t *testing.T, port int, path, method string, params any) map[string]any {
	t.Helper()
	body, _ := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": "0", "method": method, "params": params})
	resp, err := http.Post(fmt.Sprintf("http://127.0.0.1:%d%s", port, path), "application/json", bytes.NewReader(body))
	if err != nil {
		t.Fatalf("%s: %v", method, err)
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(resp.Body)
	var out map[string]any
	json.Unmarshal(b, &out)
	if e, ok := out["error"]; ok {
		t.Fatalf("%s: %v", method, e)
	}
	r, _ := out["result"].(map[string]any)
	return r
}

func startXMR(t *testing.T, bin string) wallet {
	x := &xmrNet{daemon: freePort(t), shopRPC: freePort(t), buyRPC: freePort(t)}
	dir := t.TempDir()
	startDaemon(t, filepath.Join(dir, "monerod.log"), filepath.Join(bin, "monerod"), "--regtest", "--offline", "--fixed-difficulty", "1", "--no-igd", "--non-interactive",
		"--data-dir", filepath.Join(dir, "chain"), fmt.Sprintf("--rpc-bind-port=%d", x.daemon), fmt.Sprintf("--p2p-bind-port=%d", freePort(t)), fmt.Sprintf("--zmq-rpc-bind-port=%d", freePort(t)))
	Eventually(t, "monerod up", func() bool {
		resp, err := http.Get(fmt.Sprintf("http://127.0.0.1:%d/get_height", x.daemon))
		if err == nil {
			resp.Body.Close()
		}
		return err == nil
	})
	for _, w := range []struct {
		port int
		name string
	}{{x.shopRPC, "shop"}, {x.buyRPC, "buyer"}} {
		wd := filepath.Join(dir, w.name)
		os.MkdirAll(wd, 0o700)
		startDaemon(t, filepath.Join(dir, w.name+".log"), filepath.Join(bin, "monero-wallet-rpc"), fmt.Sprintf("--daemon-address=127.0.0.1:%d", x.daemon), "--trusted-daemon",
			"--allow-mismatched-daemon-version", fmt.Sprintf("--rpc-bind-port=%d", w.port), "--disable-rpc-login", "--wallet-dir", wd, "--non-interactive")
		Eventually(t, "wallet rpc up", func() bool {
			resp, err := http.Post(fmt.Sprintf("http://127.0.0.1:%d/json_rpc", w.port), "application/json", strings.NewReader(`{"jsonrpc":"2.0","id":"0","method":"get_version"}`))
			if err == nil {
				resp.Body.Close()
			}
			return err == nil
		})
		xmrCall(t, w.port, "/json_rpc", "create_wallet", map[string]any{"filename": w.name, "language": "English", "password": ""})
	}
	x.shop = xmrCall(t, x.shopRPC, "/json_rpc", "get_address", map[string]any{"account_index": 0})["address"].(string)
	x.buy = xmrCall(t, x.buyRPC, "/json_rpc", "get_address", map[string]any{"account_index": 0})["address"].(string)
	x.mine(t, 300) // coinbase unlocks after 60 blocks; extra outputs give the ring decoys
	return x
}

func (x *xmrNet) config() map[string]any {
	return map[string]any{"enabled": true, "network": "regtest", "address": x.shop, "min_conf": 3,
		"verifier": map[string]any{"kind": "monero-wallet-rpc", "url": fmt.Sprintf("http://127.0.0.1:%d", x.shopRPC)}}
}
func (x *xmrNet) pay(t *testing.T, addr, amount string) {
	xmrCall(t, x.buyRPC, "/json_rpc", "refresh", map[string]any{})
	ip, fp, _ := strings.Cut(amount, ".")
	fp += strings.Repeat("0", 12-len(fp))
	atomic, err := strconv.ParseUint(strings.TrimLeft(ip+fp, "0"), 10, 64) // base 10: a leading 0 must not read as octal
	if err != nil {
		t.Fatalf("amount %q: %v", amount, err)
	}
	xmrCall(t, x.buyRPC, "/json_rpc", "transfer", map[string]any{"destinations": []map[string]any{{"amount": atomic, "address": addr}}, "priority": 0})
}
func (x *xmrNet) dump(t *testing.T) {
	r := xmrCall(t, x.shopRPC, "/json_rpc", "get_transfers", map[string]any{"in": true, "pool": true})
	b, _ := json.Marshal(r)
	t.Logf("shop transfers: %.3000s", b)
	r = xmrCall(t, x.buyRPC, "/json_rpc", "get_transfers", map[string]any{"out": true, "pending": true, "failed": true, "pool": true})
	b, _ = json.Marshal(r)
	t.Logf("buyer transfers: %.3000s", b)
}
func (x *xmrNet) mine(t *testing.T, n int) {
	xmrCall(t, x.daemon, "/json_rpc", "generateblocks", map[string]any{"amount_of_blocks": n, "wallet_address": x.buy})
}

// ---- Raynits regtest (experimental, local only) ----

type raynNet struct {
	bin, dir, node string
	shopWallet     string
	buyWallet      string
	buy            string
}

func startRayn(t *testing.T, bin string) wallet {
	r := &raynNet{bin: bin, dir: t.TempDir()}
	r.node = filepath.Join(r.dir, "node0")
	os.MkdirAll(r.node, 0o700)
	startDaemon(t, filepath.Join(r.node, "node.log"), filepath.Join(bin, "raynitsd"), "--network", "regtest", "--name", "node0", "--datadir", r.node, "--listen", "127.0.0.1:0", "--rpc", "127.0.0.1:0")
	Eventually(t, "raynitsd up", func() bool {
		b, _ := os.ReadFile(filepath.Join(r.node, "rpc.port"))
		return len(b) > 0
	})
	r.shopWallet, r.buyWallet = filepath.Join(r.dir, "shop.wallet"), filepath.Join(r.dir, "buyer.wallet")
	r.wallet(t, r.shopWallet, "new")
	r.wallet(t, r.buyWallet, "new")
	r.buy = r.wallet(t, r.buyWallet, "address")
	r.mine(t, 62)
	return r
}

func (r *raynNet) wallet(t *testing.T, file string, args ...string) string {
	return run(t, filepath.Join(r.bin, "raynits-wallet"), append([]string{"--wallet", file, "--node", r.node}, args...)...)
}
func (r *raynNet) config() map[string]any {
	addr := strings.TrimSpace(r.walletNoT(r.shopWallet, "address"))
	return map[string]any{"enabled": true, "network": "regtest", "address": addr, "min_conf": 3,
		"verifier": map[string]any{"kind": "raynits-wallet", "wallet_bin": filepath.Join(r.bin, "raynits-wallet"), "wallet_file": r.shopWallet, "node_dir": r.node}}
}
func (r *raynNet) walletNoT(file string, args ...string) string {
	out, _ := exec.Command(filepath.Join(r.bin, "raynits-wallet"), append([]string{"--wallet", file, "--node", r.node}, args...)...).Output()
	return string(out)
}
func (r *raynNet) pay(t *testing.T, addr, amount string) {
	r.wallet(t, r.buyWallet, "send", addr, amount)
}
func (r *raynNet) mine(t *testing.T, n int) {
	run(t, filepath.Join(r.bin, "raynits-cli"), "--node", r.node, "generate", fmt.Sprint(n), r.buy)
}
