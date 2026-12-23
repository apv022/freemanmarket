package market

import (
	"net/http"
	"net/http/httptest"
	"os"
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

func TestSellerDisputeRecovery(t *testing.T) {
	cfg := Config{DataDir: t.TempDir()}
	n, err := NewNode(cfg)
	if err != nil {
		t.Fatal(err)
	}
	id := "0123456789abcdef"
	s := n.store.st
	b := ListingBody{Status: StatusAvailable, Mode: "ship", Title: "Ring", Category: "art", Condition: "new", Price: "42", Area: "Surrey", Terms: "Canada only", Stock: 1}
	s.Own[id] = &OwnListing{ID: id, Body: b, Rev: 1}
	o := &Order{ID: "order", Item: id, Offer: b, State: "requested", Quantity: 1}
	s.Orders[o.ID] = o
	step := func(a string, owner, pass bool) {
		t.Helper()
		err := n.move(s, o, change{Action: a, Text: "private label"}, owner, nil)
		if (err == nil) != pass {
			t.Fatalf("action %s unexpected result %v", a, err)
		}
		if pass {
			if err := safelySave(n); err != nil {
				t.Fatal(err)
			}
			n, err = NewNode(cfg)
			if err != nil {
				t.Fatal(err)
			}
			s = n.store.st
			o = s.Orders["order"]
		}
	}
	step("accept", false, false)
	step("accept", true, true)
	step("receive", false, false)
	other := &Order{ID: "other", Item: id, Offer: b, State: "requested", Quantity: 1}
	if err := n.move(s, other, change{Action: "accept"}, true, nil); err == nil {
		t.Fatal("oversold")
	}
	step("address", false, true)
	file, err := os.ReadFile(n.store.path)
	if err != nil || strings.Contains(string(file), "private label") {
		t.Fatal("address stored in plaintext")
	}
	a, err := n.addressCipher(false)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = a.Open(nil, nil, o.Delivery, []byte("other")); err == nil {
		t.Fatal("address transferable")
	}
	step("dispute", true, true)
	step("handoff", true, false)
	step("receive", false, false)
	step("end", true, true)
	step("end", true, true)
	if o.State != "disputed" {
		t.Fatal("unilateral resolution")
	}
	step("end", false, true)
	step("end", false, false)
	if o.State != "canceled" || o.Delivery != nil || s.Own[id].Body.Stock != 1 {
		t.Fatal("cancel did not restore inventory or erase address")
	}
}

func safelySave(n *Node) error { return n.store.Do(func(s *State) (bool, error) { return true, nil }) }

func TestRefundRequiresBothPeople(t *testing.T) {
	n, err := NewNode(Config{DataDir: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	for _, returned := range []bool{false, true} {
		s := newState()
		id := randomID(8)
		b := ListingBody{Mode: "ship", Terms: "Canada", Status: StatusReserved, Title: "Desk", Category: "home", Price: "25", Area: "Surrey", Condition: "good"}
		s.Own[id] = &OwnListing{ID: id, Body: b, Rev: 2}
		o := &Order{ID: "abc", Item: id, State: "seller reports handoff", Offer: b, Quantity: 1, Invoice: &Invoice{Status: "depth reached"}}
		s.Orders[o.ID] = o
		step := func(act string, seller, valid bool) {
			t.Helper()
			if (n.move(s, o, change{Action: act}, seller, nil) == nil) != valid {
				t.Fatalf("unexpected decision for %s", act)
			}
		}
		step("dispute", false, true)
		step("end", true, false)
		if returned {
			step("return", false, true)
			step("returned", true, true)
		}
		step("refund", true, true)
		step("refund_received", true, false)
		step("end", true, false)
		step("refund_received", false, true)
		step("resume", true, false)
		step("end", false, true)
		step("end", true, true)
		if o.State != "canceled" || (s.Own[id].Body.Stock == 1) != returned {
			t.Fatal("return stock mismatch")
		}
	}
}

func TestDisputeCannotDiscardMoney(t *testing.T) {
	n, err := NewNode(Config{DataDir: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	for _, status := range []string{"buyer reported sending", "confirming", "partial, review amount", "extra payment, review", "reversed, review", "expired, review", "conflict, review", "depth reached"} {
		o := Order{State: "disputed", Before: "accepted", Invoice: &Invoice{Status: status, Observed: status == "expired, review"}}
		for _, seller := range []bool{true, false} {
			if n.move(newState(), &o, change{Action: "end"}, seller, nil) == nil {
				t.Fatal("dismissed", status)
			}
		}
	}
	o := Order{State: "disputed", Before: "accepted", Invoice: &Invoice{Status: "waiting"}}
	if n.move(newState(), &o, change{Action: "end"}, false, nil) != nil {
		t.Fatal("buyer cannot request cancellation")
	}
	for _, check := range []*Invoice{nil, {Status: "partial, review amount", Observed: true}, {Status: "waiting", Observed: true}} {
		if n.move(newState(), &o, change{Action: "end"}, true, check) == nil {
			t.Fatal("missing or ambiguous recheck")
		}
	}
}
