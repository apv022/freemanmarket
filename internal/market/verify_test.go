package market

import (
	"bytes"
	"context"
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestNoWalletCredential(t *testing.T) {
	cfg := Config{DataDir: t.TempDir()}
	n, err := NewNode(cfg)
	if err != nil {
		t.Fatal(err)
	}
	legacy := `{"verifier":{"kind":"bitcoind","password":"test-secret","cookie_file":"old-cookie"}}`
	r := httptest.NewRequest("PUT", "http://localhost/api/settings/payments/btc", strings.NewReader(legacy))
	r.Header.Set("X-FM-Token", n.token)
	w := httptest.NewRecorder()
	n.apiMux(nil, http.NotFoundHandler()).ServeHTTP(w, r)
	if w.Code != 400 {
		t.Fatal("accepted credential")
	}
	path := n.store.path
	raw, _ := os.ReadFile(path)
	raw = bytes.Replace(raw, []byte(`"pay":{}`), []byte(`"pay":{"btc":`+legacy+`}`), 1)
	if !bytes.Contains(raw, []byte("test-secret")) {
		t.Fatal("missing migration fixture")
	}
	if os.WriteFile(path, raw, 0600) != nil {
		t.Fatal("fixture")
	}
	if _, err = NewNode(cfg); err != nil {
		t.Fatal(err)
	}
	raw, err = os.ReadFile(path)
	if err != nil || bytes.Contains(raw, []byte("test-secret")) || bytes.Contains(raw, []byte("old-cookie")) {
		t.Fatal("obsolete credentials retained")
	}
}

func TestReceiptScope(t *testing.T) {
	dir, err := os.MkdirTemp("", "receipts")
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(dir)
	path := filepath.Join(dir, "a.fm-receipts.sock")
	ln, err := net.Listen("unix", path)
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	if os.Chmod(path, 0600) != nil {
		t.Fatal("mode")
	}
	times := make(chan int64, 2)
	times <- time.Now().Unix() - 15
	times <- time.Now().Unix()
	srv := http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "GET" || r.URL.String() != "/receipts" || r.ContentLength != 0 || r.Header.Get("Authorization") != "" {
			t.Error("request exceeded receipt scope")
		}
		json.NewEncoder(w).Encode(map[string]any{"Network": "regtest", "Currency": "btc", "Address": "fixture", "Checked": <-times})
	})}
	go srv.Serve(ln)
	defer srv.Close()
	for _, address := range []string{"fixture", "other"} {
		if _, _, err := findMatches(context.Background(), Verifier{Kind: "receipts", Socket: path}, &Payment{Currency: "btc", Network: "regtest", Address: address}); err == nil {
			t.Fatal("stale or mismatched receipt accepted")
		}
	}
}
