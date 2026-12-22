package market

import (
	"path/filepath"
	"strings"
	"testing"
)

func TestAmounts(t *testing.T) {
	for _, c := range []struct {
		in  string
		dec int
		out uint64
		ok  bool
	}{
		{"0.5", 8, 50000000, true},
		{"1", 12, 1000000000000, true},
		{"0.000000001", 8, 0, false}, // more decimals than the currency has
		{"-1", 8, 0, false},
		{"1e3", 8, 0, false},
		{"", 8, 0, false},
	} {
		v, err := ParseAmount(c.in, c.dec)
		if (err == nil) != c.ok || v != c.out {
			t.Errorf("ParseAmount(%q,%d) = %d, %v", c.in, c.dec, v, err)
		}
		if c.ok {
			if back, _ := ParseAmount(FormatAmount(v, c.dec), c.dec); back != v {
				t.Errorf("round trip of %q gave %d", c.in, back)
			}
		}
	}
}

func TestAddressesAreTestNetworkOnly(t *testing.T) {
	good := [][3]string{
		{"btc", "testnet", "tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx"},
		{"btc", "signet", "tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx"},
	}
	bad := [][3]string{
		{"btc", "mainnet", "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4"}, // mainnet is refused outright
		{"btc", "testnet", "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4"}, // a mainnet address on a test network
		{"btc", "testnet", "tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsy"}, // bad checksum
		{"xmr", "mainnet", "4" + strings.Repeat("A", 94)},
		{"xmr", "stagenet", "4" + strings.Repeat("A", 94)}, // regtest/mainnet prefix on stagenet
	}
	for _, g := range good {
		if err := ValidateAddress(g[0], g[1], g[2]); err != nil {
			t.Errorf("%v refused: %v", g, err)
		}
	}
	for _, b := range bad {
		if ValidateAddress(b[0], b[1], b[2]) == nil {
			t.Errorf("%v accepted", b)
		}
	}
}

func TestSignedListingTamper(t *testing.T) {
	id, err := LoadOrCreateIdentity(filepath.Join(t.TempDir(), "id.json"))
	if err != nil {
		t.Fatal(err)
	}
	body := ListingBody{Status: StatusAvailable, Title: "Bike", Category: Categories[0], Condition: Conditions[0], Price: "100", PriceUnit: "CAD", Area: "Whalley"}
	d, err := SignDoc(id, KindListing, "abcdef0123456789", 1, body)
	if err != nil {
		t.Fatal(err)
	}
	if err := d.Verify(); err != nil {
		t.Fatalf("fresh doc fails: %v", err)
	}
	forged := *d
	forged.Body = []byte(strings.Replace(string(d.Body), `"100"`, `"1"`, 1))
	if forged.Verify() == nil {
		t.Fatal("edited body still verifies")
	}
	other, _ := LoadOrCreateIdentity(filepath.Join(t.TempDir(), "id2.json"))
	stolen := *d
	stolen.Author = other.Pub()
	if stolen.Verify() == nil {
		t.Fatal("doc verifies under another author")
	}
}

func TestMessageRoles(t *testing.T) {
	th := &Thread{Seller: "S", Buyer: "B", Listing: "L", Reservation: "none", Payments: map[string]*Payment{}}
	n := 0
	msg := func(from, typ string) *Message {
		n++
		return &Message{ID: strings.Repeat("0", 15) + string(rune('a'+n)), Seller: "S", Buyer: "B", Listing: "L", From: from, Type: typ}
	}
	if applyMessage(th, msg("B", MsgReserve)) == nil {
		t.Error("buyer reserved the item")
	}
	if applyMessage(th, msg("B", MsgSold)) == nil {
		t.Error("buyer marked it sold")
	}
	if applyMessage(th, msg("S", MsgSold)) == nil {
		t.Error("sold before reserving")
	}
	if applyMessage(th, msg("X", MsgText)) == nil {
		t.Error("outsider joined the conversation")
	}
	if err := applyMessage(th, msg("B", MsgReserveRequest)); err != nil {
		t.Fatal(err)
	}
	if err := applyMessage(th, msg("S", MsgReserve)); err != nil {
		t.Fatal(err)
	}
	if err := applyMessage(th, msg("S", MsgSold)); err != nil || th.Reservation != "sold" {
		t.Fatalf("sold: %v %s", err, th.Reservation)
	}
}

func TestUpgradeUnsupportedMethod(t *testing.T) {
	cfg := Config{DataDir: t.TempDir()}
	n, err := NewNode(cfg)
	if err != nil {
		t.Fatal(err)
	}
	id := "1234567812345678"
	err = n.store.Do(func(s *State) (bool, error) {
		s.Settings.Pay["obsolete"] = &PayConfig{}
		s.Own[id] = &OwnListing{ID: id, Rev: 3, Body: ListingBody{Title: "Desk", Price: "50", Area: "Surrey", Condition: "good", Category: "other", Status: StatusAvailable, Accepts: []string{"btc", "obsolete"}}}
		s.Threads[id] = &Thread{Payments: map[string]*Payment{"x": {Currency: "obsolete"}}}
		return true, nil
	})
	if err != nil {
		t.Fatal(err)
	}
	for range 2 {
		restored, err := NewNode(cfg)
		if err != nil {
			t.Fatal(err)
		}
		s := restored.store.st
		if restored.Pub() != n.Pub() || len(s.Settings.Pay) != 0 || len(s.Threads[id].Payments) != 0 || s.Own[id].Rev != 4 || strings.Join(s.Own[id].Body.Accepts, ",") != "btc" {
			t.Fatal("migration failed")
		}
	}
	for _, u := range []string{"http://localhost.example.com", "http://127.0.0.1@elsewhere", "http://127.0.0.10:8000"} {
		if localRPC(u) {
			t.Error("non-local wallet accepted")
		}
	}
}
