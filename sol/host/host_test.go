package host

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"image"
	"image/png"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"os"
	"strings"
	"testing"
	"testing/fstest"
	"time"

	"github.com/btcsuite/btcd/btcec/v2"
	"github.com/btcsuite/btcd/btcec/v2/schnorr"
	"github.com/coder/websocket"

	"github.com/apv022/sol/sdk/go/sol"
	"github.com/apv022/sol/sdk/go/sol/memsol"
)

type key struct{ sk *btcec.PrivateKey }

func newKey() key { k, _ := btcec.NewPrivateKey(); return key{k} }

func (k key) pub() string { return hex.EncodeToString(schnorr.SerializePubKey(k.sk.PubKey())) }

func (k key) sign(kind int, at int64, content string, tags ...[]string) json.RawMessage {
	if tags == nil {
		tags = [][]string{}
	}
	e := Event{Pubkey: k.pub(), CreatedAt: at, Kind: kind, Tags: tags, Content: content}
	h := e.hash()
	e.ID = hex.EncodeToString(h[:])
	sig, err := schnorr.Sign(k.sk, h[:])
	if err != nil {
		panic(err)
	}
	e.Sig = hex.EncodeToString(sig.Serialize())
	return e.json()
}

func (k key) bind(person string, at int64) json.RawMessage {
	return k.sign(kindAppData, at, "", []string{"d", bindTag}, []string{"sol", person})
}

var web = fstest.MapFS{
	"index.html": {Data: []byte(`<!doctype html><html lang="en" data-theme="system"><link rel="manifest" href="./manifest.webmanifest">`)},
	"sw.js":      {Data: []byte("const HOSTED = false;")},
	"app.js":     {Data: []byte("1")},
}

type side struct {
	p *memsol.Person
	h *Host
}

func (s side) id() string { return s.p.ID }

func start(t *testing.T, p *memsol.Person) side {
	t.Helper()
	ctx, stop := context.WithCancel(context.Background())
	t.Cleanup(stop)
	h, err := New(ctx, p.Client(AppID), web, "1.0.0", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	p.OnDial(AppID, func(c net.Conn, who sol.Caller, path string) {
		if path == mailPath {
			h.market.takeMail(c, who)
		} else {
			c.Close()
		}
	})
	return side{p, h}
}

func eventually(t *testing.T, what string, ok func() bool) {
	t.Helper()
	for range 400 {
		if ok() {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("never happened: %s", what)
}

func (s side) find(kinds ...int) []*stored { return s.h.market.query([]Filter{{Kinds: kinds}}) }

func (s side) put(t *testing.T, raw, extra json.RawMessage) string {
	t.Helper()
	note, err := s.h.market.publish(context.Background(), raw, extra)
	if err != nil {
		t.Fatalf("publish: %v", err)
	}
	return note
}

func TestEventMatchesNostrTools(t *testing.T) {
	raw, err := os.ReadFile("testdata/event.json") // signed by nostr-tools, with every character that JSON may escape
	if err != nil {
		t.Fatal(err)
	}
	ev, err := parseEvent(bytes.TrimSpace(raw))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := parseEvent(ev.json()); err != nil {
		t.Fatalf("our own copy no longer verifies: %v", err)
	}
	ev.Content += "x"
	if ev.verify() == nil {
		t.Fatal("changed content still verifies")
	}
	ev.Content = strings.TrimSuffix(ev.Content, "x")
	ev.Sig = strings.Repeat("0", 128)
	if ev.verify() == nil {
		t.Fatal("no signature still verifies")
	}
}

func TestListingsReachOnlyWhoTheOwnerPicks(t *testing.T) {
	n := memsol.New()
	a, b, c := n.AddPerson("Ann"), n.AddPerson("Bo"), n.AddPerson("Cy")
	n.Pair(a, b)
	n.Pair(a, c)
	A, B, C := start(t, a), start(t, b), start(t, c)
	k, now := newKey(), time.Now().Unix()
	d := []string{"d", "pen"}
	A.put(t, k.sign(kindListing, now-10, "v1", d), nil)
	if len(B.find(kindListing))+len(C.find(kindListing)) != 0 {
		t.Fatal("shown to somebody before anyone was picked")
	}
	if err := A.h.market.Show(context.Background(), b.ID, true); err != nil {
		t.Fatal(err)
	}
	eventually(t, "Bo sees the listing", func() bool { return len(B.find(kindListing)) == 1 })
	list, err := A.h.market.People(context.Background())
	if err != nil || len(list) != 2 || !list[0].Sees || list[1].Sees {
		t.Fatalf("people: %+v %v", list, err)
	}
	A.put(t, k.sign(kindListing, now-5, "v2", d), nil)
	eventually(t, "the edit", func() bool { l := B.find(kindListing); return len(l) == 1 && l[0].ev.Content == "v2" })
	if note := A.put(t, k.sign(kindListing, now-7, "old", d), nil); note != "already here" {
		t.Fatalf("an older version was taken: %q", note)
	}
	A.put(t, k.sign(kindDelete, now-4, "", []string{"a", "30402:" + k.pub() + ":pen"}), nil)
	eventually(t, "the delete", func() bool { return len(B.find(kindListing)) == 0 })
	A.put(t, k.sign(kindListing, now-4, "back", d), nil)
	if len(A.find(kindListing)) != 0 {
		t.Fatal("a deleted version came back")
	}
	A.put(t, k.sign(kindListing, now-3, "again", d), nil)
	eventually(t, "listed again", func() bool { return len(B.find(kindListing)) == 1 })
	if err := A.h.market.Show(context.Background(), b.ID, false); err != nil {
		t.Fatal(err)
	}
	eventually(t, "Bo no longer sees it", func() bool { return len(B.find(kindListing)) == 0 })
	if len(C.find(kindListing)) != 0 {
		t.Fatal("Cy saw it")
	}
	// Everything is still there after a restart.
	if A2 := start(t, a); len(A2.find(kindListing)) != 1 {
		t.Fatal("the listing was not kept")
	}
}

func TestDeleteByAnotherKeyDoesNothing(t *testing.T) {
	n := memsol.New()
	A := start(t, n.AddPerson("Ann"))
	k, other, now := newKey(), newKey(), time.Now().Unix()
	A.put(t, k.sign(kindListing, now-10, "v1", []string{"d", "pen"}), nil)
	A.put(t, other.sign(kindDelete, now, "", []string{"a", "30402:" + k.pub() + ":pen"}), nil)
	if len(A.find(kindListing)) != 1 {
		t.Fatal("somebody else's delete worked")
	}
}

func TestOrdersGoOverSolAndWaitForPeopleWhoAreAway(t *testing.T) {
	n := memsol.New()
	a, b, c := n.AddPerson("Seller"), n.AddPerson("Buyer"), n.AddPerson("Third")
	n.Pair(a, b)
	n.Pair(b, c)
	n.Pair(a, c)
	A, B, C := start(t, a), start(t, b), start(t, c)
	seller, buyer, now := newKey(), newKey(), time.Now().Unix()
	wrapTo := func(to key) json.RawMessage { return newKey().sign(kindWrap, now, "sealed", []string{"p", to.pub()}) }
	ctx := context.Background()

	if _, err := B.h.market.publish(ctx, wrapTo(seller), nil); err == nil {
		t.Fatal("a message to an unknown key was taken")
	}
	A.put(t, seller.bind(a.ID, now-20), nil)
	A.put(t, seller.sign(kindListing, now-10, "pen", []string{"d", "pen"}), nil)
	if err := A.h.market.Show(ctx, b.ID, true); err != nil {
		t.Fatal(err)
	}
	eventually(t, "the listing", func() bool { return len(B.find(kindListing)) == 1 })

	a.SetOnline(false)
	extra, _ := json.Marshal(meta{Bind: buyer.bind(b.ID, now)})
	B.put(t, wrapTo(seller), extra)
	time.Sleep(50 * time.Millisecond)
	if len(A.find(kindWrap)) != 0 {
		t.Fatal("arrived while away")
	}
	a.SetOnline(true)
	eventually(t, "the order arrives", func() bool { return len(A.find(kindWrap)) == 1 })
	eventually(t, "nothing left waiting", func() bool { B.h.market.mu.Lock(); defer B.h.market.mu.Unlock(); return len(B.h.market.queue) == 0 })

	A.put(t, wrapTo(buyer), nil) // the seller can answer, because the buyer's key said whose it is
	eventually(t, "the answer arrives", func() bool { return len(B.find(kindWrap)) == 1 })
	if len(C.find(kindWrap)) != 0 {
		t.Fatal("a third person got a message")
	}
	B.put(t, wrapTo(buyer), json.RawMessage(`{"self":true}`))
	if len(B.find(kindWrap)) != 2 {
		t.Fatal("our own copy wasn't kept")
	}
	// After a restart the seller still knows where the buyer is.
	A2 := start(t, a)
	A2.put(t, wrapTo(buyer), nil)
	eventually(t, "an answer after a restart", func() bool { return len(B.find(kindWrap)) == 3 })
}

func TestNobodyCanClaimAnothersKey(t *testing.T) {
	n := memsol.New()
	a, b, m := n.AddPerson("Ann"), n.AddPerson("Bo"), n.AddPerson("Mal")
	n.Pair(a, b)
	n.Pair(b, m)
	A, B, M := start(t, a), start(t, b), start(t, m)
	k, now := newKey(), time.Now().Unix()
	A.put(t, k.bind(a.ID, now), nil)
	// Mal repeats Ann's note, and her listing, in his own market.
	M.put(t, k.bind(a.ID, now), nil)
	M.put(t, k.sign(kindListing, now, "pen", []string{"d", "pen"}), nil)
	_ = M.h.market.Show(context.Background(), b.ID, true)
	eventually(t, "Mal's copy", func() bool { return len(B.find(kindListing)) == 1 })
	B.h.market.mu.Lock()
	claims := B.h.market.keys[k.pub()]
	B.h.market.mu.Unlock()
	if claims[m.ID] {
		t.Fatal("Mal would get Ann's orders")
	}
}

func TestMailRules(t *testing.T) {
	n := memsol.New()
	A := start(t, n.AddPerson("Ann"))
	m, now := A.h.market, time.Now().Unix()
	line := func(raw json.RawMessage) []byte { b, _ := json.Marshal(letter{Wrap: raw}); return b }
	from := sol.Caller{Person: "someone"}
	bad := map[string][]byte{
		"junk":       []byte("{"),
		"a listing":  line(newKey().sign(kindListing, now, "x", []string{"d", "1"}, []string{"p", newKey().pub()})),
		"no address": line(newKey().sign(kindWrap, now, "x")),
	}
	for what, l := range bad {
		if m.receive(l, from) != errRefused {
			t.Errorf("took %s", what)
		}
	}
	good := func() []byte { return line(newKey().sign(kindWrap, now, "x", []string{"p", newKey().pub()})) }
	if m.receive(good(), sol.Caller{Person: "x", Agent: "bot"}) != errRefused || m.receive(good(), sol.Caller{}) != errRefused {
		t.Error("took mail from an agent or nobody")
	}
	for range mailPerMin {
		if err := m.receive(good(), from); err != nil {
			t.Fatal(err)
		}
	}
	if err := m.receive(good(), from); err == nil || err == errRefused {
		t.Errorf("no limit on one person: %v", err)
	}
	if err := m.receive(good(), sol.Caller{Person: "another"}); err != nil {
		t.Errorf("one person's flood stops another: %v", err)
	}
}

func TestPicturesFollowTheListing(t *testing.T) {
	n := memsol.New()
	a, b := n.AddPerson("Ann"), n.AddPerson("Bo")
	n.Pair(a, b)
	A, B := start(t, a), start(t, b)
	var pic bytes.Buffer
	_ = png.Encode(&pic, image.NewGray(image.Rect(0, 0, 4, 4)))
	do := func(s side, method, path string, body []byte) *httptest.ResponseRecorder {
		r := httptest.NewRequest(method, path, bytes.NewReader(body))
		r.Header.Set("Sol-Self", "1")
		r.Header.Set("X-Freeman", "1")
		w := httptest.NewRecorder()
		s.h.ServeHTTP(w, r)
		return w
	}
	w := do(A, "POST", "/sol/blob", pic.Bytes())
	var up struct{ URL string }
	if json.Unmarshal(w.Body.Bytes(), &up) != nil || !solMedia.MatchString(up.URL) {
		t.Fatalf("upload: %d %s", w.Code, w.Body)
	}
	k, now := newKey(), time.Now().Unix()
	hash := up.URL[strings.Index(up.URL, "/")+1:]
	A.put(t, k.sign(kindListing, now-10, "pen", []string{"d", "pen"}, []string{"image", up.URL}), nil)
	_ = A.h.market.Show(context.Background(), b.ID, true)
	eventually(t, "Bo's copy of the picture", func() bool { return n.HasBlob(b.ID, hash) })
	a.SetOnline(false)
	if w := do(B, "GET", "/sol/blob?u="+up.URL, nil); w.Code != 200 || w.Header().Get("Content-Type") != "image/png" || !bytes.Equal(w.Body.Bytes(), pic.Bytes()) {
		t.Fatalf("picture with the seller away: %d %s", w.Code, w.Header())
	}
	a.SetOnline(true)
	A.put(t, k.sign(kindListing, now-5, "pen", []string{"d", "pen"}), nil)
	es, _ := a.Client(AppID).Read(context.Background(), sol.Address(a.ID, AppID, feedMarket), 1, 100)
	if _, rel := sol.BlobRefs(es[len(es)-1].Body); len(rel) != 1 || rel[0] != hash {
		t.Fatalf("the old picture wasn't let go: %v", rel)
	}
	// Something that isn't a picture is never served as one.
	w = do(A, "POST", "/sol/blob", []byte("<svg onload=alert(1)>"))
	_ = json.Unmarshal(w.Body.Bytes(), &up)
	if w := do(A, "GET", "/sol/blob?u="+up.URL, nil); w.Code != 404 {
		t.Fatalf("served an svg: %d", w.Code)
	}
}

func TestOnlyTheOwnerGetsIn(t *testing.T) {
	A := start(t, memsol.New().AddPerson("Ann"))
	try := func(method, path string, h map[string]string) int {
		r := httptest.NewRequest(method, path, strings.NewReader("{}"))
		for k, v := range h {
			r.Header.Set(k, v)
		}
		w := httptest.NewRecorder()
		A.h.ServeHTTP(w, r)
		return w.Code
	}
	me := map[string]string{"Sol-Self": "1", "Sol-Person": A.id()}
	with := func(kv ...string) map[string]string {
		out := map[string]string{"Sol-Self": "1", "Sol-Person": A.id()}
		for i := 0; i < len(kv); i += 2 {
			out[kv[i]] = kv[i+1]
		}
		return out
	}
	for _, c := range []struct {
		why, method, path string
		h                 map[string]string
		want              int
	}{
		{"owner", "GET", "/", me, 200},
		{"no caller", "GET", "/", nil, 403},
		{"a contact", "GET", "/", map[string]string{"Sol-Person": "someone"}, 403},
		{"a contact, files", "GET", "/app.js", map[string]string{"Sol-Person": "someone"}, 403},
		{"an agent", "GET", "/sol/people", with("Sol-Agent", "bot"), 403},
		{"another app", "GET", "/sol/people", with("Sol-App", "other"), 403},
		{"another site", "GET", "/sol/people", with("Sec-Fetch-Site", "cross-site"), 403},
		{"another app's page", "GET", "/sol/people", with("Sec-Fetch-Site", "same-site"), 403},
		{"our page", "GET", "/sol/people", with("Sec-Fetch-Site", "same-origin"), 200},
		{"a form post", "POST", "/sol/people", me, 403},
		{"unknown", "GET", "/sol/nothing", me, 404},
		{"no such file", "GET", "/../go.mod", me, 307},
		{"backup that isn't locked", "POST", "/sol/backup", with("X-Freeman", "1"), 400},
		{"private address", "POST", "/sol/fetch", with("X-Freeman", "1", "X-Up-Method", "GET", "X-Up-Url", "https://127.0.0.1:1/"), 502},
		{"plain http", "POST", "/sol/fetch", with("X-Freeman", "1", "X-Up-Method", "GET", "X-Up-Url", "http://example.com/"), 400},
		{"own address, but writing", "POST", "/sol/fetch", with("X-Freeman", "1", "X-Up-Method", "POST", "X-Up-Own", "1", "X-Up-Url", "http://127.0.0.1:1/"), 400},
		{"a file", "POST", "/sol/fetch", with("X-Freeman", "1", "X-Up-Method", "GET", "X-Up-Own", "1", "X-Up-Url", "file:///etc/passwd"), 400},
		{"media from home", "GET", "/sol/media?url=https://192.168.1.1/x.png", me, 502},
	} {
		if got := try(c.method, c.path, c.h); got != c.want {
			t.Errorf("%s: %d, want %d", c.why, got, c.want)
		}
	}
	r := httptest.NewRequest("GET", "/", nil)
	r.Header.Set("Sol-Self", "1")
	w := httptest.NewRecorder()
	A.h.ServeHTTP(w, r)
	if !strings.Contains(w.Body.String(), `data-host="sol"`) || !strings.Contains(w.Body.String(), "/_sol/manifest.webmanifest") {
		t.Fatalf("page: %s", w.Body)
	}
}

func TestPublicAddresses(t *testing.T) {
	for a, want := range map[string]bool{"1.1.1.1": true, "2606:4700::1111": true, "127.0.0.1": false, "10.0.0.8": false, "192.168.1.2": false, "172.16.3.4": false,
		"169.254.169.254": false, "100.100.100.100": false, "0.0.0.0": false, "::1": false, "fd00::1": false, "fe80::1": false, "::ffff:10.0.0.1": false, "::ffff:127.0.0.1": false,
		"64:ff9b::a00:1": false, "2002:a00:1::": false, "224.0.0.1": false, "255.255.255.255": false} {
		if got := public(netip.MustParseAddr(a)); got != want {
			t.Errorf("%s: %v", a, got)
		}
	}
}

func TestMediaTypes(t *testing.T) {
	for _, c := range []struct{ first, said, want string }{
		{"\x89PNG\r\n\x1a\n", "text/html", "image/png"},
		{"<svg xmlns=", "image/svg+xml", ""},
		{"<!doctype html>", "image/png", ""},
		{"\x00\x00\x00\x20ftypisom", "", "video/mp4"},
		{"\x00\x00\x00\x20ftypavif", "", "image/avif"},
		{"\x01\x02\x03\x04", "video/mp4", "video/mp4"},
		{"\x01\x02\x03\x04", "application/octet-stream", ""},
	} {
		if got := mediaType([]byte(c.first), c.said); got != c.want {
			t.Errorf("%q: %q, want %q", c.first, got, c.want)
		}
	}
}

// A page's connection to a relay of the owner's own, and to the Sol market, over the event stream.
func TestBridge(t *testing.T) {
	A := start(t, memsol.New().AddPerson("Ann"))
	echo := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		c, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		defer c.CloseNow()
		for {
			typ, m, err := c.Read(r.Context())
			if err != nil {
				return
			}
			if string(m) == "bye" {
				c.Close(websocket.StatusNormalClosure, "")
				return
			}
			_ = c.Write(r.Context(), typ, append([]byte("echo "), m...))
		}
	}))
	defer echo.Close()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { r.Header.Set("Sol-Self", "1"); A.h.ServeHTTP(w, r) }))
	defer srv.Close()
	var id [16]byte
	_, _ = rand.Read(id[:])
	sid := hex.EncodeToString(id[:])
	res, err := http.Get(srv.URL + "/sol/stream?s=" + sid)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	lines := bufio.NewScanner(res.Body)
	next := func() frame {
		for lines.Scan() {
			if d, ok := strings.CutPrefix(lines.Text(), "data: "); ok {
				var f frame
				_ = json.Unmarshal([]byte(d), &f)
				return f
			}
		}
		t.Fatal("stream ended")
		return frame{}
	}
	send := func(fs ...request) int {
		b, _ := json.Marshal(map[string]any{"s": sid, "f": fs})
		r, _ := http.NewRequest("POST", srv.URL+"/sol/send", bytes.NewReader(b))
		r.Header.Set("X-Freeman", "1")
		res, err := http.DefaultClient.Do(r)
		if err != nil {
			t.Fatal(err)
		}
		_, _ = io.Copy(io.Discard, res.Body)
		res.Body.Close()
		return res.StatusCode
	}
	want := func(c int, typ, d string) {
		t.Helper()
		if f := next(); f.C != c || f.T != typ || (d != "*" && f.D != d) {
			t.Fatalf("got %+v, want %d %s %q", f, c, typ, d)
		}
	}
	want(0, "ready", "")
	ws := "ws" + strings.TrimPrefix(echo.URL, "http")
	send(request{C: 1, Op: "open", URL: ws, Own: true}, request{C: 1, Op: "msg", D: "one"}, request{C: 1, Op: "msg", D: "two"})
	want(1, "open", "")
	want(1, "msg", "echo one")
	want(1, "msg", "echo two")
	send(request{C: 1, Op: "msg", D: "bye"})
	want(1, "close", "*")
	send(request{C: 2, Op: "open", URL: ws}) // the same address, but not one the owner typed in
	want(2, "close", "*")
	send(request{C: 3, Op: "open", URL: strings.Replace(ws, "ws", "wss", 1)})
	want(3, "close", errPrivate.Error())

	k, now := newKey(), time.Now().Unix()
	ev := k.sign(kindListing, now, "pen", []string{"d", "pen"})
	var parsed Event
	_ = json.Unmarshal(ev, &parsed)
	send(request{C: 4, Op: "open", URL: SolRelay}, request{C: 4, Op: "msg", D: `["REQ","s",{"kinds":[30402]}]`}, request{C: 4, Op: "msg", D: fmt.Sprintf(`["EVENT",%s]`, ev)})
	want(4, "open", "")
	want(4, "msg", `["EOSE","s"]`)
	want(4, "msg", fmt.Sprintf(`["EVENT","s",%s]`, ev))
	want(4, "msg", `["OK","`+parsed.ID+`",true,""]`)
	send(request{C: 4, Op: "msg", D: strings.Replace(fmt.Sprintf(`["EVENT",%s]`, ev), `"content":"pen"`, `"content":"cheap"`, 1)})
	want(4, "msg", `["OK","`+parsed.ID+`",false,"not a valid signed event"]`)
	send(request{C: 4, Op: "close"})
	want(4, "close", "closed")
	res.Body.Close()
	eventually(t, "the session ends with the page", func() bool { return send(request{C: 9, Op: "close"}) == http.StatusGone })
}

func TestBackupIsKeptAsItCame(t *testing.T) {
	A := start(t, memsol.New().AddPerson("Ann"))
	do := func(method, body string) *httptest.ResponseRecorder {
		r := httptest.NewRequest(method, "/sol/backup", strings.NewReader(body))
		r.Header.Set("Sol-Self", "1")
		r.Header.Set("X-Freeman", "1")
		w := httptest.NewRecorder()
		A.h.ServeHTTP(w, r)
		return w
	}
	if w := do("GET", ""); w.Code != 404 {
		t.Fatal(w.Code)
	}
	b := `{"freeman_backup":1,"lock":"ncryptsec1abc","data":"zz"}`
	if w := do("POST", b); w.Code != 200 {
		t.Fatal(w.Body)
	}
	var got struct{ File string }
	_ = json.Unmarshal(do("GET", "").Body.Bytes(), &got)
	if got.File != b {
		t.Fatal(got.File)
	}
	if st, err := os.Stat(A.h.backupFile()); err != nil || st.Mode().Perm() != 0o600 {
		t.Fatal(st.Mode(), err)
	}
}
