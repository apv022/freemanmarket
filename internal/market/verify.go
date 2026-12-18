package market

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"time"
)

// A match is a payment the seller's wallet sees for a request's address and exact amount.
type match struct {
	ID    string
	Confs int
}

// findMatches asks the seller's own wallet or node, read-only, for incoming payments to the
// request's address with its exact amount. It never sends anything.
func findMatches(ctx context.Context, v Verifier, p *Payment) ([]match, uint64, error) {
	switch v.Kind {
	case "bitcoind":
		return btcMatches(ctx, v, p)
	case "monero-wallet-rpc":
		return xmrMatches(ctx, v, p)
	case "raynits-wallet":
		return raynMatches(ctx, v, p)
	case "", "none":
		return nil, 0, errNoVerifier
	}
	return nil, 0, errors.New("unknown verifier")
}

var errNoVerifier = errors.New("no wallet check set up; confirm receipt by hand")

func rpcPost(ctx context.Context, url, user, pass string, req any, out any) error {
	body, _ := json.Marshal(req)
	r, err := http.NewRequestWithContext(ctx, "POST", url, bytes.NewReader(body))
	if err != nil {
		return err
	}
	r.Header.Set("Content-Type", "application/json")
	if user != "" || pass != "" {
		r.SetBasicAuth(user, pass)
	}
	resp, err := (&http.Client{Timeout: 30 * time.Second}).Do(r)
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
	if err := dec.Decode(out); err != nil {
		return fmt.Errorf("wallet RPC answered %d: %.200s", resp.StatusCode, b)
	}
	return nil
}

func btcMatches(ctx context.Context, v Verifier, p *Payment) ([]match, uint64, error) {
	user, pass := v.User, v.Password
	if v.CookieFile != "" {
		b, err := os.ReadFile(v.CookieFile)
		if err != nil {
			return nil, 0, fmt.Errorf("cookie file: %w", err)
		}
		user, pass, _ = strings.Cut(strings.TrimSpace(string(b)), ":")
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
	var out []match
	for _, t := range resp.Result {
		if t.Category != "receive" || t.Address != p.Address {
			continue
		}
		amt, err := ParseAmount(t.Amount.String(), 8)
		if err != nil || amt != p.Amount {
			continue
		}
		out = append(out, match{ID: fmt.Sprintf("%s:%d", t.TxID, t.Vout), Confs: t.Confirmations})
	}
	return out, 0, nil
}

func xmrMatches(ctx context.Context, v Verifier, p *Payment) ([]match, uint64, error) {
	type tr struct {
		TxID          string `json:"txid"`
		Amount        uint64 `json:"amount"`
		Address       string `json:"address"`
		Confirmations int    `json:"confirmations"`
	}
	var refresh struct{}
	rpcPost(ctx, strings.TrimRight(v.URL, "/")+"/json_rpc", v.User, v.Password, map[string]any{"jsonrpc": "2.0", "id": "0", "method": "refresh"}, &refresh)
	var resp struct {
		Result struct {
			In   []tr `json:"in"`
			Pool []tr `json:"pool"`
		} `json:"result"`
		Error *struct {
			Message string `json:"message"`
		} `json:"error"`
	}
	err := rpcPost(ctx, strings.TrimRight(v.URL, "/")+"/json_rpc", v.User, v.Password, map[string]any{"jsonrpc": "2.0", "id": "0", "method": "get_transfers", "params": map[string]any{"in": true, "pool": true, "all_accounts": true}}, &resp)
	if err != nil {
		return nil, 0, err
	}
	if resp.Error != nil {
		return nil, 0, errors.New("monero-wallet-rpc: " + resp.Error.Message)
	}
	var out []match
	for _, t := range append(resp.Result.In, resp.Result.Pool...) {
		if t.Address == p.Address && t.Amount == p.Amount {
			out = append(out, match{ID: t.TxID, Confs: t.Confirmations})
		}
	}
	return out, 0, nil
}

// raynMatches reads the seller's Raynits wallet through its own command-line tool
// (sync, then notes). The tool only reads here.
func raynMatches(ctx context.Context, v Verifier, p *Payment) ([]match, uint64, error) {
	run := func(args ...string) (string, error) {
		ctx, cancel := context.WithTimeout(ctx, 60*time.Second)
		defer cancel()
		full := append([]string{"--wallet", v.WalletFile, "--node", v.NodeDir}, args...)
		out, err := exec.CommandContext(ctx, v.WalletBin, full...).CombinedOutput()
		if err != nil {
			return "", fmt.Errorf("raynits-wallet %s: %v: %.200s", args[0], err, out)
		}
		return string(out), nil
	}
	syncOut, err := run("sync")
	if err != nil {
		return nil, 0, err
	}
	var tip uint64
	fmt.Sscanf(syncOut, "height %d", &tip)
	notes, err := run("notes")
	if err != nil {
		return nil, 0, err
	}
	var out []match
	sc := bufio.NewScanner(strings.NewReader(notes))
	for sc.Scan() {
		// "<amount> RAYN (<atomic>) height <h> received <state...>"; older builds omit the unit
		f := strings.Fields(sc.Text())
		hi := -1
		for i, w := range f {
			if w == "height" {
				hi = i
				break
			}
		}
		if hi < 1 || hi+2 >= len(f) || f[hi+2] != "received" {
			continue
		}
		amt, err := ParseAmount(f[0], 8)
		if hi >= 3 && strings.HasPrefix(f[2], "(") { // the exact atomic amount, when shown
			if a, aerr := strconv.ParseUint(strings.Trim(f[2], "()"), 10, 64); aerr == nil {
				amt, err = a, nil
			}
		}
		h, herr := strconv.ParseUint(f[hi+1], 10, 64)
		if err != nil || herr != nil || amt != p.Amount || h < p.StartHeight {
			continue
		}
		confs := 0
		if tip >= h {
			confs = int(tip-h) + 1
		}
		out = append(out, match{ID: fmt.Sprintf("h%d:%d", h, amt), Confs: confs})
	}
	return out, tip, nil
}
