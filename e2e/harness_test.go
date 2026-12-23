package e2e

import (
	"bufio"
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"mime/multipart"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"
)

// These tests run real, separate freemanmarket processes, each with its own data directory
// and ports, and drive them only through their HTTP interfaces.

var binPath string

func TestMain(m *testing.M) {
	dir, err := os.MkdirTemp("", "fm-e2e-bin")
	if err != nil {
		panic(err)
	}
	binPath = filepath.Join(dir, "freemanmarket")
	out, err := exec.Command("go", "build", "-o", binPath, "../cmd/freemanmarket").CombinedOutput()
	if err != nil {
		fmt.Fprintf(os.Stderr, "build failed: %v\n%s", err, out)
		os.Exit(1)
	}
	out, err = exec.Command("go", "build", "-o", binPath+"-receipts", "../cmd/receipts").CombinedOutput()
	if err != nil {
		panic(string(out))
	}
	code := m.Run()
	os.RemoveAll(dir)
	os.Exit(code)
}

func freePort(t *testing.T) int {
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	return l.Addr().(*net.TCPAddr).Port
}

// Peer is one running node.
type Peer struct {
	t                  *testing.T
	Name               string
	Data               string
	UIPort             int
	ShopPort           int
	SolFile, SolOrders string
	P2PPort            int
	cmd                *exec.Cmd
	UI                 string
	P2P                string
	Pub                string
	Invite             string
	token              string
	log                *bytes.Buffer
}

func NewPeer(t *testing.T, name string) *Peer {
	p := &Peer{t: t, Name: name, Data: t.TempDir(), UIPort: freePort(t), ShopPort: freePort(t), P2PPort: freePort(t)}
	p.Start()
	t.Cleanup(p.Stop)
	return p
}

var lineRe = regexp.MustCompile(`^\s+(UI|peers|key|invite):\s+(\S+)`)

func (p *Peer) Start() { p.startBinary("") }
func (p *Peer) startBinary(pilot string) {
	p.log = &bytes.Buffer{}
	p.cmd = exec.Command(binPath, "-sol-orders", p.SolOrders, "-sol-connection", p.SolFile, "-data", p.Data, "-name", p.Name,
		"-shop", fmt.Sprintf("127.0.0.1:%d", p.ShopPort), "-ui", fmt.Sprintf("127.0.0.1:%d", p.UIPort), "-p2p", fmt.Sprintf("127.0.0.1:%d", p.P2PPort), "-sync", "1s")
	if pilot != "" {
		p.cmd = exec.Command(pilot, "-data", p.Data, "-name", p.Name, "-ui", fmt.Sprintf("127.0.0.1:%d", p.UIPort), "-p2p", fmt.Sprintf("127.0.0.1:%d", p.P2PPort))
	}
	out, _ := p.cmd.StdoutPipe()
	p.cmd.Stderr = p.log
	if err := p.cmd.Start(); err != nil {
		p.t.Fatal(err)
	}
	sc := bufio.NewScanner(out)
	got := 0
	for got < 4 && sc.Scan() {
		if m := lineRe.FindStringSubmatch(sc.Text()); m != nil {
			switch m[1] {
			case "UI":
				p.UI = m[2]
			case "peers":
				p.P2P = m[2]
			case "key":
				p.Pub = m[2]
			case "invite":
				p.Invite = m[2]
			}
			got++
		}
	}
	go io.Copy(io.Discard, out)
	if got < 4 {
		p.t.Fatalf("%s did not start: %s", p.Name, p.log)
	}
	resp, err := http.Get(p.UI + "/")
	if err != nil {
		p.t.Fatal(err)
	}
	b, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	m := regexp.MustCompile(`name="fm-token" content="([0-9a-f]+)"`).FindSubmatch(b)
	if m == nil {
		p.t.Fatalf("no token in page")
	}
	p.token = string(m[1])
}

func (p *Peer) Stop() {
	if p.cmd == nil || p.cmd.Process == nil {
		return
	}
	p.cmd.Process.Signal(os.Interrupt)
	done := make(chan struct{})
	go func() { p.cmd.Wait(); close(done) }()
	select {
	case <-done:
	case <-time.After(10 * time.Second):
		p.cmd.Process.Kill()
		<-done
	}
	p.cmd = nil
}

func (p *Peer) Restart() { p.Stop(); p.Start() }

// Call makes a local API call and decodes the answer. It fails the test on an error status
// unless wantCode is given.
func (p *Peer) Call(method, path string, body any, out any, wantCode ...int) int {
	p.t.Helper()
	var rd io.Reader
	ct := ""
	switch b := body.(type) {
	case nil:
	case *bytes.Buffer:
		rd = b
		ct = "multipart"
	default:
		j, _ := json.Marshal(b)
		rd = bytes.NewReader(j)
		ct = "application/json"
	}
	req, _ := http.NewRequest(method, p.UI+path, rd)
	req.Header.Set("X-FM-Token", p.token)
	if ct != "" && ct != "multipart" {
		req.Header.Set("Content-Type", ct)
	}
	if ct == "multipart" {
		req.Header.Set("Content-Type", lastMultipartCT)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		p.t.Fatalf("%s %s %s: %v", p.Name, method, path, err)
	}
	defer resp.Body.Close()
	rb, _ := io.ReadAll(resp.Body)
	want := 200
	if len(wantCode) > 0 {
		want = wantCode[0]
	}
	if resp.StatusCode != want {
		p.t.Fatalf("%s %s %s: got %d want %d: %s", p.Name, method, path, resp.StatusCode, want, rb)
	}
	if out != nil {
		if err := json.Unmarshal(rb, out); err != nil {
			p.t.Fatalf("%s %s %s: decode: %v: %s", p.Name, method, path, err, rb)
		}
	}
	return resp.StatusCode
}

var lastMultipartCT string

func (p *Peer) UploadPhoto(data []byte) string {
	var buf bytes.Buffer
	w := multipart.NewWriter(&buf)
	fw, _ := w.CreateFormFile("photo", "x.png")
	fw.Write(data)
	w.Close()
	lastMultipartCT = w.FormDataContentType()
	var r struct{ Hash string }
	p.Call("POST", "/api/photos", &buf, &r)
	return r.Hash
}

func (p *Peer) Sync() { p.Call("POST", "/api/sync", map[string]any{}, nil) }

// Eventually retries cond until it holds or times out.
func Eventually(t *testing.T, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(20 * time.Second)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(200 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for: %s", what)
}

type Listing struct {
	Key, Author, ID, Title, Price, Status, Area, Seller, Description string
	Rev                                                              int
	Photos, Accepts                                                  []string
	Mine, Favorite                                                   bool
}

func (p *Peer) Listings(query string) []Listing {
	var out []Listing
	p.Call("GET", "/api/listings?"+query, nil, &out)
	return out
}

func (p *Peer) Find(author, id string) *Listing {
	for _, l := range p.Listings("status=any") {
		if l.Author == author && l.ID == id {
			return &l
		}
	}
	return nil
}

type Pay struct {
	ID, Currency, Network, Address, State, URI, TxID string
	AmountText                                       string `json:"amount_text"`
	Amount                                           uint64
	Confs                                            int
	CheckErr                                         string `json:"check_err"`
}

type Thread struct {
	Key, Seller, Buyer, Listing, Reservation, Title, Role string
	Messages                                              []struct {
		Type, Text, From, State string
	}
	PayList []Pay `json:"pay_list"`
	Pending int
}

func (p *Peer) Thread(key string) Thread {
	var t Thread
	p.Call("GET", "/api/threads/"+key, nil, &t)
	return t
}

func (p *Peer) RawP2P(method, path string, body any) (int, []byte) {
	j, _ := json.Marshal(body)
	req, _ := http.NewRequest(method, p.P2P+path, bytes.NewReader(j))
	req.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		p.t.Fatal(err)
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, b
}

func contains(s, sub string) bool { return strings.Contains(s, sub) }

// With returns a handle on the same peer that reports failures to t (for subtests).
func (p *Peer) With(t *testing.T) *Peer { c := *p; c.t = t; return &c }

// HasThread reports whether the peer has the conversation, without failing.
func (p *Peer) HasThread(key string) bool {
	var ts []Thread
	p.Call("GET", "/api/threads", nil, &ts)
	for _, x := range ts {
		if x.Key == key {
			return true
		}
	}
	return false
}
