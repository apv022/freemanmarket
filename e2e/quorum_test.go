package e2e

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"testing"
)

// TestRegtestQuorum is a protocol experiment, not a service. All signing is
// inside disposable Bitcoin Core wallets. Freeman has no signing RPC.
func TestRegtestQuorum(t *testing.T) {
	bin := os.Getenv("FM_BITCOIN_BIN")
	if bin == "" {
		t.Skip("set FM_BITCOIN_BIN for Bitcoin Core regtest")
	}
	b := startBTC(t, bin).(*btcNet)
	b.cli(t, "createwallet", "mediator")
	// Kill only this test's isolated Core daemon. The test runner retains
	// the negotiated terms and each transaction artifact across crashes.
	crash := func() {
		t.Helper()
		height := b.cli(t, "getblockcount")
		b.cli(t, "gettxoutsetinfo")
		if err := b.process.Process.Kill(); err != nil {
			t.Fatal(err)
		}
		b.process.Wait()
		b.start(t)
		if after := b.cli(t, "getblockcount"); after != height {
			t.Fatalf("chain restart %s expected %s", after, height)
		}
		var loaded []string
		decode(t, b.cli(t, "listwallets"), &loaded)
		for _, name := range []string{"buyer", "shop", "mediator"} {
			if !slices.Contains(loaded, name) {
				b.cli(t, "loadwallet", name)
			}
		}
	}
	var keys []string
	for _, name := range []string{"shop", "buyer", "mediator"} {
		w := "-rpcwallet=" + name
		var info struct{ Pubkey string }
		decode(t, b.cli(t, w, "getaddressinfo", b.cli(t, w, "getnewaddress")), &info)
		keys = append(keys, info.Pubkey)
	}
	var dest struct{ Address, Descriptor string }
	decode(t, b.cli(t, "createmultisig", "2", asJSON(t, keys), "bech32"), &dest)
	crash()
	for i, tc := range []struct{ name, first, second, pay string }{
		{"cooperative without mediator", "shop", "buyer", "shop"},
		{"refund after dispute", "buyer", "mediator", "buyer"},
		{"seller award", "mediator", "shop", "shop"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			tx := b.cli(t, "-rpcwallet=buyer", "sendtoaddress", dest.Address, "1")
			b.mine(t, 1)
			crash()
			var raw struct {
				Vout []struct {
					N            int
					ScriptPubKey struct{ Address string }
				}
			}
			decode(t, b.cli(t, "getrawtransaction", tx, "true", b.cli(t, "getbestblockhash")), &raw)
			vout := -1
			for _, x := range raw.Vout {
				if x.ScriptPubKey.Address == dest.Address {
					vout = x.N
				}
			}
			if vout < 0 {
				t.Fatal("funding output missing")
			}
			target := b.cli(t, "-rpcwallet="+tc.pay, "getnewaddress")
			in := fmt.Sprintf(`[{"txid":"%s","vout":%d}]`, tx, vout)
			psbt := b.cli(t, "createpsbt", in, asJSON(t, map[string]float64{target: 0.9999}))
			psbt = b.cli(t, "utxoupdatepsbt", psbt, asJSON(t, []string{dest.Descriptor}))
			crash()
			var partial struct {
				Psbt     string
				Complete bool
			}
			decode(t, b.cli(t, "-rpcwallet="+tc.first, "walletprocesspsbt", psbt), &partial)
			if partial.Complete {
				t.Fatal("one signer was enough")
			}
			// A stopped signer and a missing mediator cannot complete a dispute.
			// Recover the pending transfer independently of the second wallet.
			file := filepath.Join(t.TempDir(), "pending.psbt")
			if err := os.WriteFile(file, []byte(partial.Psbt), 0600); err != nil {
				t.Fatal(err)
			}
			backup := filepath.Join(t.TempDir(), "wallet.bak")
			b.cli(t, "-rpcwallet="+tc.second, "backupwallet", backup)
			crash()
			restored := fmt.Sprintf("restore%d", i)
			b.cli(t, "restorewallet", restored, backup)
			pending, err := os.ReadFile(file)
			if err != nil {
				t.Fatal(err)
			}
			var signed struct {
				Psbt     string
				Complete bool
			}
			decode(t, b.cli(t, "-rpcwallet="+restored, "walletprocesspsbt", string(pending)), &signed)
			if !signed.Complete {
				t.Fatal("second signer could not finish")
			}
			crash()
			var result struct{ Hex string }
			decode(t, b.cli(t, "finalizepsbt", signed.Psbt), &result)
			txid := b.cli(t, "sendrawtransaction", result.Hex)
			crash()
			// The mempool need not survive a crash. Re-submit the same transaction
			// only if absent rather than constructing a second payout.
			var pool []string
			decode(t, b.cli(t, "getrawmempool"), &pool)
			if !slices.Contains(pool, txid) {
				b.cli(t, "sendrawtransaction", result.Hex)
			}
			b.mine(t, 1)
			if b.cli(t, "-rpcwallet="+tc.pay, "getreceivedbyaddress", target) != "0.99990000" {
				t.Fatal("wrong award")
			}
		})
	}
}
func asJSON(t *testing.T, v any) string {
	t.Helper()
	raw, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	return string(raw)
}
func decode(t *testing.T, s string, v any) {
	t.Helper()
	if json.Unmarshal([]byte(s), v) != nil {
		t.Fatal("invalid wallet response")
	}
}
