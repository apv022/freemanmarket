package market

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestReceipt(t *testing.T) {
	exact := match{ID: "one", Amount: 10, Confs: 3}
	for _, tc := range []struct {
		in   []match
		old  string
		late bool
		want string
	}{
		{nil, "", false, "waiting"},
		{nil, "buyer reported sending", false, "waiting"},
		{[]match{exact}, "", false, "depth reached"},
		{[]match{exact}, "", true, "expired, review"},
		{[]match{exact, exact}, "", false, "conflict, review"},
		{[]match{exact, {ID: "two", Amount: 10, Confs: 3}}, "", false, "extra payment, review"},
		{[]match{{ID: "one", Amount: 5, Confs: 3}}, "", false, "partial, review amount"},
		{[]match{{ID: "one", Amount: 10, Confs: 1}}, "", false, "confirming"},
		{nil, "depth reached", false, "reversed, review"},
	} {
		if got := receipt(tc.in, 10, 3, tc.old, tc.late); got != tc.want {
			t.Errorf("%s want %s", got, tc.want)
		}
	}
}

func TestGuestBoundaries(t *testing.T) {
	n, err := NewNode(Config{DataDir: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	h := n.shopMux(http.NotFoundHandler())
	request := func(path, key, body string, status int) {
		r := httptest.NewRequest("POST", path, strings.NewReader(body))
		r.Header.Set("Authorization", "Bearer "+key)
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if w.Code != status {
			t.Errorf("%s got %d want %d", path, w.Code, status)
		}
	}
	key := strings.Repeat("b", 64)
	request("/api/state", key, "{}", 404)
	request("/order", "", "{}", 403)
	request("/order", key, `{"Action":"accept","Seller":true}`, 400)
	request("/order", key, `{"Action":"message","Text":"`+strings.Repeat("x", 8193)+`"}`, 400)
	request("/order", key, `{"Action":"receive"}`, 409)
}
