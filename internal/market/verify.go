package market

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// A match is a payment the seller's wallet sees for a request's address and exact amount.
type match struct {
	Amount uint64
	ID     string
	Confs  int
}

var errNoVerifier = errors.New("no wallet check set up; confirm receipt by hand")

func localRPC(raw string) bool {
	u, err := url.Parse(raw)
	return err == nil && u.Scheme == "http" && u.User == nil && u.RawQuery == "" && u.Fragment == "" && (u.Hostname() == "127.0.0.1" || u.Hostname() == "::1" || u.Hostname() == "localhost")
}

func receiptPath(path string) bool {
	return filepath.IsAbs(path) && strings.HasSuffix(path, ".fm-receipts.sock") && filepath.Clean(path) == path
}
func findMatches(ctx context.Context, v Verifier, p *Payment) ([]match, uint64, error) {
	if v.Kind != "receipts" || !receiptPath(v.Socket) || p.Network != "regtest" {
		return nil, 0, errNoVerifier
	}
	invalid := errors.New("check the local receipt reader, currency and address")
	info, err := os.Lstat(v.Socket)
	if err != nil || info.Mode()&os.ModeSocket == 0 || info.Mode().Perm()&0077 != 0 {
		return nil, 0, invalid
	}
	transport := &http.Transport{DisableKeepAlives: true, DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, "unix", v.Socket)
	}}
	client := http.Client{Transport: transport, Timeout: 30 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	r, _ := http.NewRequestWithContext(ctx, "GET", "http://localhost/receipts", nil)
	res, err := client.Do(r)
	if err != nil {
		return nil, 0, invalid
	}
	defer res.Body.Close()
	var batch struct {
		Network, Currency, Address string
		Matches                    []match
		Checked                    int64
	}
	d := json.NewDecoder(io.LimitReader(res.Body, 2<<20))
	d.DisallowUnknownFields()
	if res.StatusCode != 200 || d.Decode(&batch) != nil || d.Decode(&struct{}{}) != io.EOF || batch.Network != "regtest" || batch.Currency != p.Currency || batch.Address != p.Address || time.Now().Unix()-batch.Checked > 10 || batch.Checked > time.Now().Unix()+1 {
		return nil, 0, invalid
	}
	var out []match
	for _, m := range batch.Matches {
		if m.ID == "" || len(m.ID) > 90 || m.Amount == 0 {
			return nil, 0, invalid
		}
		if p.Amount == 0 || m.Amount == p.Amount {
			out = append(out, m)
		}
	}
	return out, 0, nil
}
