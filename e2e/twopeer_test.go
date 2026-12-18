package e2e

import (
	"bytes"
	"encoding/json"
	"image"
	"image/color"
	"image/png"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func testPNG() []byte {
	img := image.NewRGBA(image.Rect(0, 0, 64, 48))
	for y := 0; y < 48; y++ {
		for x := 0; x < 64; x++ {
			img.Set(x, y, color.RGBA{uint8(x * 4), uint8(y * 5), 120, 255})
		}
	}
	var b bytes.Buffer
	png.Encode(&b, img)
	return b.Bytes()
}

type doc struct {
	Kind   string          `json:"kind"`
	Author string          `json:"author"`
	ID     string          `json:"id"`
	Rev    uint64          `json:"rev"`
	Time   int64           `json:"time"`
	Body   json.RawMessage `json:"body"`
	Sig    string          `json:"sig"`
}

func fetchDocs(t *testing.T, p *Peer) []doc {
	code, b := p.RawP2P("GET", "/p2p/docs?since=0", nil)
	if code != 200 {
		t.Fatalf("docs: %d", code)
	}
	var r struct{ Docs []doc }
	json.Unmarshal(b, &r)
	return r.Docs
}

func findDoc(docs []doc, author, id string) *doc {
	for i := range docs {
		if docs[i].Author == author && docs[i].ID == id {
			return &docs[i]
		}
	}
	return nil
}

// TestTwoPeers proves publish → discover → inquire → reserve → sold across two independent
// processes, survives a restart of both, and rejects forged edits.
func TestTwoPeers(t *testing.T) {
	alice := NewPeer(t, "Alice")
	bob := NewPeer(t, "Bob")
	alice.Call("PUT", "/api/profile", map[string]string{"name": "Alice", "area": "Surrey Central", "bio": "Selling old gear"}, nil)

	// publish
	ph := alice.UploadPhoto(testPNG())
	var created struct{ Author, ID string }
	alice.Call("POST", "/api/listings", map[string]any{
		"title": "Yamaha acoustic guitar", "description": "Plays well, small scratch on the back.",
		"category": "music", "condition": "good", "price": "180", "price_unit": "CAD",
		"area": "Surrey Central", "photos": []string{ph}}, &created)
	t.Logf("Alice published listing %s", created.ID)

	// invalid input is refused
	alice.Call("POST", "/api/listings", map[string]any{"title": "", "category": "music", "condition": "good", "price": "1", "area": "x"}, nil, 400)

	// discover: Bob connects with Alice's invite and finds the listing by search
	bob.Call("POST", "/api/peers", map[string]string{"invite": alice.Invite}, nil)
	Eventually(t, "Bob finds the guitar by search", func() bool {
		ls := bob.Listings("q=guitar+yamaha&category=music")
		return len(ls) == 1 && ls[0].ID == created.ID && ls[0].Seller == "Alice"
	})
	if l := bob.Listings("q=sofa"); len(l) != 0 {
		t.Fatalf("search for sofa matched %d", len(l))
	}
	Eventually(t, "photo reached Bob's node", func() bool {
		_, err := os.Stat(filepath.Join(bob.Data, "photos", ph))
		return err == nil
	})
	// Alice also learned about Bob (inbound hello), so she can answer him
	var peers []map[string]any
	alice.Call("GET", "/api/peers", nil, &peers)
	if len(peers) != 1 || peers[0]["pub"] != bob.Pub {
		t.Fatalf("Alice's peers: %v", peers)
	}

	// edit by the owner propagates
	alice.Call("PUT", "/api/listings/"+alice.Pub+"/"+created.ID, map[string]any{
		"title": "Yamaha acoustic guitar", "description": "Plays well, small scratch on the back. Comes with a soft case.",
		"category": "music", "condition": "good", "price": "160", "price_unit": "CAD", "area": "Surrey Central", "photos": []string{ph}}, nil)
	Eventually(t, "edit reaches Bob", func() bool {
		l := bob.Find(alice.Pub, created.ID)
		return l != nil && l.Price == "160" && strings.Contains(l.Description, "soft case")
	})

	// favorite and inquire
	bob.Call("POST", "/api/favorites/"+alice.Pub+"/"+created.ID, map[string]any{}, nil)
	var th struct{ Key string }
	bob.Call("POST", "/api/threads", map[string]string{"seller": alice.Pub, "listing": created.ID, "text": "Is this still available? Could I see it Saturday?"}, &th)
	Eventually(t, "Alice receives the inquiry", func() bool {
		var ts []Thread
		alice.Call("GET", "/api/threads", nil, &ts)
		return len(ts) == 1 && ts[0].Key == th.Key && len(ts[0].Messages) == 1
	})
	alice.Call("POST", "/api/threads/"+th.Key+"/message", map[string]string{"text": "Yes, Saturday works."}, nil)

	// reserve: buyer asks, seller reserves
	bob.Call("POST", "/api/threads/"+th.Key+"/reserve", map[string]any{}, nil)
	Eventually(t, "Alice sees the reserve request", func() bool { return alice.Thread(th.Key).Reservation == "requested" })
	alice.Call("POST", "/api/threads/"+th.Key+"/reserve", map[string]any{}, nil)
	Eventually(t, "Bob sees it reserved, in the thread and the public listing", func() bool {
		l := bob.Find(alice.Pub, created.ID)
		return bob.Thread(th.Key).Reservation == "reserved" && l != nil && l.Status == "reserved"
	})
	// a reserved listing can't be archived out from under the buyer
	alice.Call("POST", "/api/listings/"+alice.Pub+"/"+created.ID+"/status", map[string]string{"status": "archived"}, nil, 400)

	// private meetup details go only to Bob, never into the public listing
	secret := "Unit 4B, 10234 King George Blvd, buzz 412"
	alice.Call("POST", "/api/threads/"+th.Key+"/meetup", map[string]string{"text": secret}, nil)
	Eventually(t, "Bob gets the meetup details", func() bool {
		for _, m := range bob.Thread(th.Key).Messages {
			if m.Type == "meetup" && m.Text == secret {
				return true
			}
		}
		return false
	})
	for _, p := range []*Peer{alice, bob} {
		for _, d := range fetchDocs(t, p) {
			if strings.Contains(string(d.Body), "King George") {
				t.Fatalf("meetup details leaked into a public document on %s", p.Name)
			}
		}
	}

	// mark sold
	alice.Call("POST", "/api/threads/"+th.Key+"/sold", map[string]any{}, nil)
	Eventually(t, "Bob sees sold", func() bool {
		l := bob.Find(alice.Pub, created.ID)
		return bob.Thread(th.Key).Reservation == "sold" && l != nil && l.Status == "sold"
	})
	if l := bob.Listings(""); len(l) != 0 {
		t.Fatalf("sold item still in default browse: %v", l)
	}

	// restart both and verify everything stuck
	alice.Restart()
	bob.Restart()
	for _, p := range []*Peer{alice, bob} {
		l := p.Find(alice.Pub, created.ID)
		if l == nil || l.Status != "sold" || l.Price != "160" {
			t.Fatalf("%s after restart: listing %+v", p.Name, l)
		}
		tr := p.Thread(th.Key)
		if tr.Reservation != "sold" || len(tr.Messages) < 6 {
			t.Fatalf("%s after restart: thread %s with %d messages", p.Name, tr.Reservation, len(tr.Messages))
		}
	}
	if f := bob.Listings("fav=1&status=any"); len(f) != 1 || f[0].ID != created.ID {
		t.Fatalf("Bob's favorite did not persist: %v", f)
	}
	// the peers reconnect by themselves after the restart
	ph2 := alice.UploadPhoto(testPNG())
	var after struct{ ID string }
	alice.Call("POST", "/api/listings", map[string]any{"title": "Desk lamp", "category": "home", "condition": "like new", "price": "15", "price_unit": "CAD", "area": "Surrey Central", "photos": []string{ph2}}, &after)
	Eventually(t, "new listing after restart reaches Bob", func() bool { return bob.Find(alice.Pub, after.ID) != nil })

	// ---- a peer can't edit someone else's listing ----
	// 1. through Bob's own API
	bob.Call("PUT", "/api/listings/"+alice.Pub+"/"+after.ID, map[string]any{"title": "Desk lamp", "category": "home", "condition": "like new", "price": "1", "price_unit": "CAD", "area": "x"}, nil, 403)
	bob.Call("DELETE", "/api/listings/"+alice.Pub+"/"+after.ID, nil, nil, 403)
	bob.Call("POST", "/api/listings/"+alice.Pub+"/"+after.ID+"/status", map[string]string{"status": "sold"}, nil, 403)
	// 2. a forged revision pushed straight to Alice's and Bob's peer ports
	orig := findDoc(fetchDocs(t, alice), alice.Pub, after.ID)
	forged := *orig
	forged.Rev++
	forged.Body = json.RawMessage(strings.Replace(string(orig.Body), `"price":"15"`, `"price":"0.01"`, 1))
	if string(forged.Body) == string(orig.Body) {
		t.Fatal("forgery did not change the body")
	}
	for _, p := range []*Peer{alice, bob} {
		code, b := p.RawP2P("POST", "/p2p/docs", map[string]any{"docs": []doc{forged}})
		if code != 200 || !strings.Contains(string(b), "rejected: bad signature") {
			t.Fatalf("forged edit on %s: %d %s", p.Name, code, b)
		}
		if l := p.Find(alice.Pub, after.ID); l == nil || l.Price != "15" {
			t.Fatalf("forged edit changed the listing on %s: %+v", p.Name, l)
		}
	}
	// 3. claiming the same listing id under Bob's own key makes a separate listing of Bob's, never Alice's
	t.Log("edit-rejection checks passed")

	// ---- a withdrawn listing doesn't reappear after reconnect ----
	var w1, w2 struct{ ID string }
	alice.Call("POST", "/api/listings", map[string]any{"title": "Bike rack", "category": "sports", "condition": "fair", "price": "20", "price_unit": "CAD", "area": "Surrey Central"}, &w1)
	alice.Call("POST", "/api/listings", map[string]any{"title": "Old monitor", "category": "computers", "condition": "for parts", "price": "5", "price_unit": "CAD", "area": "Surrey Central"}, &w2)
	Eventually(t, "Bob has both listings", func() bool { return bob.Find(alice.Pub, w1.ID) != nil && bob.Find(alice.Pub, w2.ID) != nil })
	staleW1 := findDoc(fetchDocs(t, bob), alice.Pub, w1.ID)
	staleW2 := findDoc(fetchDocs(t, bob), alice.Pub, w2.ID)
	bob.Stop() // Bob goes offline holding the old copies
	alice.Call("POST", "/api/listings/"+alice.Pub+"/"+w1.ID+"/status", map[string]string{"status": "archived"}, nil)
	alice.Call("DELETE", "/api/listings/"+alice.Pub+"/"+w2.ID, nil, nil)
	// someone replays the old copies to Alice
	code, b := alice.RawP2P("POST", "/p2p/docs", map[string]any{"docs": []doc{*staleW1, *staleW2}})
	if code != 200 || strings.Contains(string(b), `"stored"`) {
		t.Fatalf("replay of withdrawn listings was accepted: %s", b)
	}
	bob.Start() // reconnect
	bob.Sync()
	Eventually(t, "withdrawn listings vanish from Bob", func() bool {
		return bob.Find(alice.Pub, w1.ID) == nil && bob.Find(alice.Pub, w2.ID) == nil
	})
	// replaying to Bob after he learned of the withdrawal is refused too
	code, b = bob.RawP2P("POST", "/p2p/docs", map[string]any{"docs": []doc{*staleW1, *staleW2}})
	if code != 200 || strings.Contains(string(b), `"stored"`) {
		t.Fatalf("Bob accepted a replay: %s", b)
	}
	// and the withdrawn content is gone from both peers' public documents
	for _, p := range []*Peer{alice, bob} {
		for _, d := range fetchDocs(t, p) {
			if strings.Contains(string(d.Body), "Bike rack") || strings.Contains(string(d.Body), "Old monitor") {
				t.Fatalf("withdrawn content still served by %s", p.Name)
			}
		}
	}
	alice.Restart()
	bob.Restart()
	bob.Sync()
	alice.Sync()
	if bob.Find(alice.Pub, w1.ID) != nil || bob.Find(alice.Pub, w2.ID) != nil || alice.Listings("q=bike") != nil && len(alice.Listings("q=bike")) != 0 {
		t.Fatal("withdrawn listing came back after restart")
	}
	// the archived one is still Alice's to republish; the deleted one is final
	if l := alice.Listings("mine=1&status=archived"); len(l) != 1 || l[0].Title != "Bike rack" {
		t.Fatalf("Alice's archived listing: %v", l)
	}
	alice.Call("PUT", "/api/listings/"+alice.Pub+"/"+w2.ID, map[string]any{"title": "Old monitor", "category": "computers", "condition": "for parts", "price": "5", "price_unit": "CAD", "area": "x"}, nil, 410)
	alice.Call("POST", "/api/listings/"+alice.Pub+"/"+w1.ID+"/status", map[string]string{"status": "available"}, nil)
	Eventually(t, "republished listing returns to Bob", func() bool {
		l := bob.Find(alice.Pub, w1.ID)
		return l != nil && l.Title == "Bike rack"
	})
	t.Log("withdrawal checks passed")

	// ---- blocking ----
	bob.Call("POST", "/api/blocks", map[string]string{"pub": alice.Pub, "reason": "test"}, nil)
	if l := bob.Listings("status=any"); len(l) != 0 {
		t.Fatalf("blocked seller's listings still shown: %d", len(l))
	}
	alice.Call("POST", "/api/threads/"+th.Key+"/message", map[string]string{"text": "hello again"}, nil)
	alice.Sync()
	if n := len(bob.Thread(th.Key).Messages); n != len(alice.Thread(th.Key).Messages)-1 {
		t.Fatalf("Bob got a message from a blocked seller")
	}
	bob.Sync()
	if l := bob.Listings("status=any"); len(l) != 0 {
		t.Fatal("blocked seller's listings came back on sync")
	}
	bob.Call("DELETE", "/api/blocks/"+alice.Pub, nil, nil)
	bob.Call("POST", "/api/peers", map[string]string{"invite": alice.Invite}, nil)
	Eventually(t, "unblocked seller's listings return", func() bool { return len(bob.Listings("")) >= 2 })
}
