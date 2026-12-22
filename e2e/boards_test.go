package e2e

import (
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"os/exec"
	"strings"
	"testing"
)

func TestIndependentBoards(t *testing.T) {
	seller := NewPeer(t, "Ferns")
	one := NewPeer(t, "Campus")
	two := NewPeer(t, "Makers")
	item := map[string]string{"title": "Brass lamp", "category": "home", "price": "35", "price_unit": "CAD", "area": "Surrey", "condition": "good"}
	seller.Call("POST", "/api/listings", item, nil)
	item["title"] = "stolen keys"
	seller.Call("POST", "/api/listings", item, nil, 400)
	var export struct {
		Own []map[string]json.RawMessage
		URL string
	}
	seller.Call("GET", "/api/board", nil, &export)
	var key string
	board := func(p *Peer, n int) {
		t.Helper()
		res, err := http.Get(fmt.Sprintf("http://127.0.0.1:%d/board", p.ShopPort))
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		var data struct{ Cards []struct{ Key, Link string } }
		if err := json.NewDecoder(res.Body).Decode(&data); err != nil || len(data.Cards) != n {
			t.Fatal("incorrect board contents")
		}
		if n > 0 {
			key = data.Cards[0].Key
			if data.Cards[0].Link != export.URL+"/#item/"+strings.Trim(string(export.Own[0]["id"]), "\"") {
				t.Fatal("broken shop link")
			}
		}
	}
	for _, p := range []*Peer{one, two} {
		bundle := map[string]any{"Action": "add", "Offer": export.Own[0], "Link": export.URL}
		p.Call("POST", "/api/board", bundle, nil)
		p.Call("POST", "/api/board", bundle, nil, 400)
		bundle["Link"] = "javascript:invalid"
		p.Call("POST", "/api/board", bundle, nil, 400)
		board(p, 1)
	}
	if os.Getenv("FM_BROWSER") == "1" {
		cmd := exec.Command("node", "ui/boards.js", fmt.Sprintf("http://127.0.0.1:%d", one.ShopPort), fmt.Sprintf("http://127.0.0.1:%d", two.ShopPort))
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("%v: %s", err, out)
		}
		board(one, 0)
		board(two, 1)
		one.Call("POST", "/api/board", map[string]string{"Action": "show", "Key": key}, nil)
	}
	seller.Stop()
	one.Call("POST", "/api/board", map[string]string{"Action": "hide", "Key": key}, nil)
	one.Restart()
	board(one, 0)
	board(two, 1)
	seller.Start()
	if len(seller.Listings("")) != 1 {
		t.Fatal("shop lost")
	}
	export.Own[0]["rev"] = json.RawMessage("99")
	two.Call("POST", "/api/board", map[string]any{"Action": "add", "Offer": export.Own[0], "Link": export.URL}, nil, 400)
}
