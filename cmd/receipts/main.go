// Command receipts exposes one fixed regtest receiving address over a
// private Unix socket. It has no RPC passthrough or buyer-controlled inputs.
package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"github.com/apv022/freemanmarket/internal/market"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"
)

type match struct {
	Amount uint64
	ID     string
	Confs  int
}
type observer struct{ URL, Daemon, Password string }

func main() {
	socket := flag.String("socket", "", "private path ending in .fm-receipts.sock")
	cur := flag.String("currency", "", "btc or xmr")
	addr := flag.String("address", "", "one regtest receiving address")
	port := flag.Int("port", 0, "local regtest RPC port")
	daemon := flag.Int("daemon", 0, "local Monero fakechain port")
	pass := flag.String("password-file", "", "private password file for the restricted receipts user")
	flag.Parse()
	dir, err := os.Stat(filepath.Dir(*socket))
	if err != nil || dir.Mode().Perm()&0077 != 0 || !filepath.IsAbs(*socket) || !strings.HasSuffix(*socket, ".fm-receipts.sock") || *port < 1 || *port > 65535 || market.ValidateAddress(*cur, "regtest", *addr) != nil {
		log.Fatal("check regtest address, port and private socket directory")
	}
	v := observer{URL: fmt.Sprintf("http://127.0.0.1:%d", *port)}
	read := xmrMatches
	switch *cur {
	case "btc":
		read = btcMatches
		info, err := os.Lstat(*pass)
		if err != nil || !info.Mode().IsRegular() || info.Mode().Perm()&0077 != 0 || info.Size() > 512 {
			log.Fatal("private receipts password file required")
		}
		b, err := os.ReadFile(*pass)
		if err != nil || strings.TrimSpace(string(b)) == "" {
			log.Fatal("receipts password unavailable")
		}
		v.Password = strings.TrimSpace(string(b))
		v.URL += "/wallet/watch"
	case "xmr":
		if *daemon < 1 || *daemon > 65535 {
			log.Fatal("set the fakechain port")
		}
		v.Daemon = fmt.Sprintf("http://127.0.0.1:%d", *daemon)
	default:
		log.Fatal("unknown currency")
	}
	ln, err := net.Listen("unix", *socket)
	if err != nil {
		log.Fatal("choose an unused socket path")
	}
	if os.Chmod(*socket, 0600) != nil {
		ln.Close()
		log.Fatal("cannot limit access")
	}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /receipts", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "GET" || r.URL.RawQuery != "" || r.ContentLength != 0 {
			http.Error(w, "unsupported", 400)
			return
		}
		ms, _, err := read(r.Context(), v, &market.Payment{Address: *addr})
		if err != nil {
			http.Error(w, "practice wallet unavailable", 503)
			return
		}
		w.Header().Set("Cache-Control", "no-store")
		json.NewEncoder(w).Encode(map[string]any{"Network": "regtest", "Currency": *cur, "Address": *addr, "Matches": ms, "Checked": time.Now().Unix()})
	})
	server := http.Server{Handler: mux, ReadTimeout: 3 * time.Second, WriteTimeout: 32 * time.Second, IdleTimeout: 5 * time.Second}
	log.Fatal(server.Serve(ln))
}
func rpcPost(ctx context.Context, url, user, pass string, req any, out any) error {
	if !strings.HasPrefix(url, "http://127.0.0.1:") {
		return errors.New("wallet must be on this machine")
	}
	body, _ := json.Marshal(req)
	r, err := http.NewRequestWithContext(ctx, "POST", url, bytes.NewReader(body))
	if err != nil {
		return err
	}
	r.Header.Set("Content-Type", "application/json")
	if user != "" || pass != "" {
		r.SetBasicAuth(user, pass)
	}
	resp, err := (&http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }, Timeout: 30 * time.Second}).Do(r)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(io.LimitReader(resp.Body, 16<<20))
	if resp.StatusCode == 401 {
		return errors.New("wallet RPC refused the login")
	}
	dec := json.NewDecoder(bytes.NewReader(b))
	dec.UseNumber()
	if err := dec.Decode(out); err != nil || resp.StatusCode != 200 {
		return fmt.Errorf("wallet RPC answered %d", resp.StatusCode)
	}
	return nil
}

func btcMatches(ctx context.Context, v observer, p *market.Payment) ([]match, uint64, error) {
	user, pass := "receipts", v.Password
	var info struct{ Result struct{ Chain string } }
	var wallet struct {
		Result struct {
			Enabled *bool `json:"private_keys_enabled"`
		}
	}
	var address struct {
		Result struct {
			Mine  bool `json:"ismine"`
			Watch bool `json:"iswatchonly"`
		}
	}
	call := func(method string, params any, out any) error {
		return rpcPost(ctx, v.URL, user, pass, map[string]any{"jsonrpc": "1.0", "id": "fm", "method": method, "params": params}, out)
	}
	if call("getblockchaininfo", []string{}, &info) != nil || info.Result.Chain != "regtest" ||
		call("getwalletinfo", []string{}, &wallet) != nil || wallet.Result.Enabled == nil || *wallet.Result.Enabled ||
		call("getaddressinfo", []string{p.Address}, &address) != nil || !(address.Result.Mine || address.Result.Watch) {
		return nil, 0, errors.New("use an imported address in a watch-only regtest wallet")
	}
	var resp struct {
		Result []struct {
			Address       string      `json:"address"`
			Category      string      `json:"category"`
			Amount        json.Number `json:"amount"`
			Confirmations int         `json:"confirmations"`
			TxID          string      `json:"txid"`
			Vout          int         `json:"vout"`
			Time          int64       `json:"time"`
		} `json:"result"`
		Error *struct {
			Message string `json:"message"`
		} `json:"error"`
	}
	err := rpcPost(ctx, v.URL, user, pass, map[string]any{"jsonrpc": "1.0", "id": "fm", "method": "listtransactions", "params": []any{"*", 1000, 0, true}}, &resp)
	if err != nil {
		return nil, 0, err
	}
	if resp.Error != nil {
		return nil, 0, errors.New("bitcoind: " + resp.Error.Message)
	}
	if resp.Result == nil || len(resp.Result) >= 1000 {
		return nil, 0, errors.New("wallet history incomplete")
	}
	var out []match
	for _, t := range resp.Result {
		if t.Category != "receive" || t.Address != p.Address {
			continue
		}
		amt, err := market.ParseAmount(t.Amount.String(), 8)
		if err != nil {
			return nil, 0, err
		}
		out = append(out, match{Amount: amt, ID: fmt.Sprintf("%s:%d", t.TxID, t.Vout), Confs: t.Confirmations})
	}
	return out, 0, nil
}

func xmrMatches(ctx context.Context, v observer, p *market.Payment) ([]match, uint64, error) {
	type tr struct {
		TxID          string `json:"txid"`
		Amount        uint64 `json:"amount"`
		Address       string `json:"address"`
		Confirmations int    `json:"confirmations"`
	}
	var chain struct{ Result struct{ Nettype string } }
	var account struct{ Result struct{ Address string } }
	call := func(url, method string, out any) error {
		return rpcPost(ctx, url+"/json_rpc", "", "", map[string]any{"jsonrpc": "2.0", "id": "0", "method": method}, out)
	}
	if call(v.Daemon, "get_info", &chain) != nil || chain.Result.Nettype != "fakechain" || call(v.URL, "get_address", &account) != nil || account.Result.Address != p.Address {
		return nil, 0, errors.New("check practice chain and receiving wallet")
	}
	var refresh struct{ Error any }
	if err := rpcPost(ctx, strings.TrimRight(v.URL, "/")+"/json_rpc", "", "", map[string]any{"jsonrpc": "2.0", "id": "0", "method": "refresh"}, &refresh); err != nil || refresh.Error != nil {
		return nil, 0, errors.New("wallet refresh failed")
	}
	var resp struct {
		Result struct {
			In   []tr `json:"in"`
			Pool []tr `json:"pool"`
		} `json:"result"`
		Error *struct {
			Message string `json:"message"`
		} `json:"error"`
	}
	err := rpcPost(ctx, strings.TrimRight(v.URL, "/")+"/json_rpc", "", "", map[string]any{"jsonrpc": "2.0", "id": "0", "method": "get_transfers", "params": map[string]any{"in": true, "pool": true, "all_accounts": true}}, &resp)
	if err != nil {
		return nil, 0, err
	}
	if resp.Error != nil {
		return nil, 0, errors.New("monero-wallet-rpc: " + resp.Error.Message)
	}
	var out []match
	for _, t := range append(resp.Result.In, resp.Result.Pool...) {
		if t.Address == p.Address && (p.Amount == 0 || t.Amount == p.Amount) {
			out = append(out, match{Amount: t.Amount, ID: t.TxID, Confs: t.Confirmations})
		}
	}
	return out, 0, nil
}
