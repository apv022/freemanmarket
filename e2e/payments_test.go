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
// regtest and Monero regtest. The buyer pays from their own wallet
// (driven here by each project's own command-line tool or RPC); Freeman Market only issues
// the request and, for the seller, reads the seller's wallet.
//
// It needs the node binaries; it skips otherwise:
//
//	FM_BITCOIN_BIN=/path/with/bitcoind+bitcoin-cli
//	FM_MONERO_BIN=/path/with/monerod+monero-wallet-rpc
func TestPayments(t *testing.T) {
	nets := map[string]string{"btc": os.Getenv("FM_BITCOIN_BIN"), "xmr": os.Getenv("FM_MONERO_BIN")}
	have := false
	for _, v := range nets {
		have = have || v != ""
	}
	if !have {
		t.Skip("set FM_BITCOIN_BIN and/or FM_MONERO_BIN to run against local test networks")
	}
	alice := NewPeer(t, "Alice")
	bob := NewPeer(t, "Bob")
	bob.Call("POST", "/api/peers", map[string]string{"invite": alice.Invite}, nil)

	// accepting a currency needs it turned on first, with a test-network address
	alice.Call("POST", "/api/listings", map[string]any{"title": "x", "category": "other", "condition": "good", "price": "1", "price_unit": "BTC", "area": "y", "accepts": []string{"btc"}}, nil, 400)
	alice.Call("PUT", "/api/settings/payments/btc", map[string]any{"enabled": true, "network": "regtest", "address": "bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq"}, nil, 400) // mainnet refused
	alice.Call("PUT", "/api/settings/payments/btc", map[string]any{"enabled": true, "network": "main", "address": "bcrt1q7wtmr09y4l04nwwpr7zpkmhg5upejxjrj7ts6n"}, nil, 400)

	for _, cur := range []string{"btc", "xmr"} {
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
			if p.State != "requested" || p.Network != "regtest" || !strings.HasPrefix(p.AmountText, "0.5") || p.AmountText == "0.5" {
				t.Fatalf("request: %+v", p)
			}
			scheme := map[string]string{"btc": "bitcoin:", "xmr": "monero:"}[cur]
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
			{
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
		t.Fatalf("%s failed: %v", filepath.Base(name), err)
	}
	return strings.TrimSpace(string(out))
}

func startDaemon(t *testing.T, logPath, name string, args ...string) *exec.Cmd {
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
	return cmd
}

// ---- Bitcoin Core regtest ----

type btcNet struct {
	process      *exec.Cmd
	auth, socket string
	bin, dir     string
	port         int
	shop, buy    string
}

func (b *btcNet) cli(t *testing.T, args ...string) string {
	t.Helper()
	return run(t, filepath.Join(b.bin, "bitcoin-cli"), append([]string{"-regtest", "-datadir=" + b.dir, fmt.Sprintf("-rpcport=%d", b.port)}, args...)...)
}

func startBTC(t *testing.T, bin string) wallet {
	b := &btcNet{bin: bin, dir: t.TempDir(), port: freePort(t)}
	var auth struct{ Password, RPCAUTH string }
	raw := run(t, "python3", filepath.Join(bin, "../share/rpcauth/rpcauth.py"), "-j", "receipts")
	if json.Unmarshal([]byte(raw), &auth) != nil || auth.Password == "" {
		t.Fatal("generate practice user")
	}
	b.auth = auth.RPCAUTH
	password := filepath.Join(b.dir, "reader")
	if err := os.WriteFile(password, []byte(auth.Password), 0600); err != nil {
		t.Fatal(err)
	}
	b.start(t)
	b.cli(t, "createwallet", "shop")
	b.cli(t, "createwallet", "buyer")
	b.shop = b.cli(t, "-rpcwallet=shop", "getnewaddress")
	b.cli(t, "createwallet", "watch", "true", "true")
	var desc struct{ Descriptor string }
	if json.Unmarshal([]byte(b.cli(t, "getdescriptorinfo", "addr("+b.shop+")")), &desc) != nil {
		t.Fatal("address descriptor")
	}
	if !strings.Contains(b.cli(t, "-rpcwallet=watch", "importdescriptors", fmt.Sprintf(`[{"desc":"%s","timestamp":0}]`, desc.Descriptor)), `"success": true`) {
		t.Fatal("watch import")
	}
	// A harmless request outside the four-method allowlist must fail.
	denied, _ := http.NewRequest("POST", fmt.Sprintf("http://127.0.0.1:%d", b.port), strings.NewReader(`{"jsonrpc":"1.0","id":"probe","method":"listwallets","params":[]}`))
	denied.SetBasicAuth("receipts", auth.Password)
	response, err := http.DefaultClient.Do(denied)
	if err != nil || response.StatusCode != 403 {
		t.Fatal("Core receipt credential is not restricted")
	}
	response.Body.Close()
	b.socket = startReader(t, "btc", b.port, b.shop, "-password-file", password)
	b.buy = b.cli(t, "-rpcwallet=buyer", "getnewaddress")
	b.cli(t, "generatetoaddress", "101", b.buy)
	return b
}

func (b *btcNet) config() map[string]any {
	return map[string]any{"enabled": true, "network": "regtest", "address": b.shop, "min_conf": 3,
		"verifier": map[string]any{"kind": "receipts", "socket": b.socket}}
}
func (b *btcNet) pay(t *testing.T, addr, amount string) {
	b.cli(t, "-rpcwallet=buyer", "sendtoaddress", addr, amount)
}
func (b *btcNet) mine(t *testing.T, n int) { b.cli(t, "generatetoaddress", fmt.Sprint(n), b.buy) }

// ---- Monero regtest ----

type xmrNet struct {
	socket                  string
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
	var setup *exec.Cmd
	for _, w := range []struct {
		port int
		name string
	}{{x.shopRPC, "shop"}, {x.buyRPC, "buyer"}} {
		wd := filepath.Join(dir, w.name)
		os.MkdirAll(wd, 0o700)
		walletProcess := startDaemon(t, filepath.Join(dir, w.name+".log"), filepath.Join(bin, "monero-wallet-rpc"), fmt.Sprintf("--daemon-address=127.0.0.1:%d", x.daemon), "--trusted-daemon",
			"--allow-mismatched-daemon-version", fmt.Sprintf("--rpc-bind-port=%d", w.port), "--disable-rpc-login", "--wallet-dir", wd, "--non-interactive")
		if w.name == "shop" {
			setup = walletProcess
		}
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
	// Reconstruct an incoming-only wallet under a new, private directory.
	rpc := func(method string, params any) map[string]any {
		return xmrCall(t, x.shopRPC, "/json_rpc", method, params)
	}
	view := rpc("query_key", map[string]string{"key_type": "view_key"})["key"]
	rpc("close_wallet", map[string]any{})
	rpc("generate_from_keys", map[string]any{"filename": "watch", "address": x.shop, "viewkey": view, "restore_height": 0, "password": ""})
	if rpc("get_address", map[string]any{})["address"] != x.shop {
		t.Fatal("wrong view wallet")
	}
	rpc("close_wallet", map[string]any{})
	setup.Process.Signal(os.Interrupt)
	if err := setup.Wait(); err != nil {
		t.Fatal("stopping disposable setup wallet", err)
	}
	isolated := filepath.Join(dir, "incoming-only")
	if err := os.Mkdir(isolated, 0700); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"watch", "watch.keys"} {
		if err := os.Rename(filepath.Join(dir, "shop", name), filepath.Join(isolated, name)); err != nil {
			t.Fatal(err)
		}
	}
	watch := freePort(t)
	startDaemon(t, filepath.Join(dir, "watch.log"), filepath.Join(bin, "monero-wallet-rpc"), fmt.Sprintf("--daemon-address=127.0.0.1:%d", x.daemon), "--trusted-daemon", "--allow-mismatched-daemon-version", fmt.Sprintf("--rpc-bind-port=%d", watch), "--disable-rpc-login", "--wallet-file", filepath.Join(isolated, "watch"), "--password", "", "--non-interactive")
	Eventually(t, "incoming-only observer", func() bool {
		resp, err := http.Get(fmt.Sprintf("http://127.0.0.1:%d", watch))
		if err == nil {
			resp.Body.Close()
		}
		return err == nil
	})
	x.socket = startReader(t, "xmr", watch, x.shop, "-daemon", fmt.Sprint(x.daemon))
	x.buy = xmrCall(t, x.buyRPC, "/json_rpc", "get_address", map[string]any{"account_index": 0})["address"].(string)
	x.mine(t, 300) // coinbase unlocks after 60 blocks; extra outputs give the ring decoys
	return x
}

func (x *xmrNet) config() map[string]any {
	return map[string]any{"enabled": true, "network": "regtest", "address": x.shop, "min_conf": 3,
		"verifier": map[string]any{"kind": "receipts", "socket": x.socket}}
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
func (x *xmrNet) mine(t *testing.T, n int) {
	xmrCall(t, x.daemon, "/json_rpc", "generateblocks", map[string]any{"amount_of_blocks": n, "wallet_address": x.buy})
}

func (b *btcNet) start(t *testing.T) {
	bin := b.bin
	b.process = startDaemon(t, filepath.Join(b.dir, "log"), filepath.Join(bin, "bitcoind"), "-regtest", "-datadir="+b.dir, fmt.Sprintf("-rpcport=%d", b.port), "-listen=0", "-server", "-fallbackfee=0.0002", "-txindex=0", "-rpcauth="+b.auth, "-rpcwhitelistdefault=0", "-rpcwhitelist=receipts:getblockchaininfo,getaddressinfo,getwalletinfo,listtransactions")
	Eventually(t, "bitcoind up", func() bool {
		_, err := exec.Command(filepath.Join(bin, "bitcoin-cli"), "-regtest", "-datadir="+b.dir, fmt.Sprintf("-rpcport=%d", b.port), "getblockcount").Output()
		return err == nil
	})
}

func startReader(t *testing.T, currency string, port int, address string, extra ...string) string {
	dir, err := os.MkdirTemp("", "fm-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(dir) })
	socket := filepath.Join(dir, "shop.fm-receipts.sock")
	args := []string{"-currency", currency, "-port", fmt.Sprint(port), "-address", address, "-socket", socket}
	startDaemon(t, filepath.Join(dir, "receipts.log"), binPath+"-receipts", append(args, extra...)...)
	Eventually(t, "receipt socket", func() bool { _, err := os.Stat(socket); return err == nil })
	return socket
}
