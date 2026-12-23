// Standalone local NIP-01 Nostr relay implemented purely in Go standard library.
// Used as a second independent relay implementation alongside relay-node.mjs in tests.
package main

import (
	"bufio"
	"crypto/sha1"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"net"
	"net/http"
	"strings"
	"sync"
)

type Event struct {
	ID        string     `json:"id"`
	Pubkey    string     `json:"pubkey"`
	CreatedAt int64      `json:"created_at"`
	Kind      int        `json:"kind"`
	Tags      [][]string `json:"tags"`
	Content   string     `json:"content"`
	Sig       string     `json:"sig"`
}

type wsConn struct {
	net.Conn
	br *bufio.Reader
	mu sync.Mutex
}

func (w *wsConn) sendText(b []byte) error {
	w.mu.Lock()
	defer w.mu.Unlock()
	var hdr []byte
	n := len(b)
	if n < 126 {
		hdr = []byte{0x81, byte(n)}
	} else if n < 65536 {
		hdr = make([]byte, 4)
		hdr[0], hdr[1] = 0x81, 126
		binary.BigEndian.PutUint16(hdr[2:], uint16(n))
	} else {
		hdr = make([]byte, 10)
		hdr[0], hdr[1] = 0x81, 127
		binary.BigEndian.PutUint64(hdr[2:], uint64(n))
	}
	if _, err := w.Conn.Write(hdr); err != nil {
		return err
	}
	_, err := w.Conn.Write(b)
	return err
}

func (w *wsConn) readFrame() (byte, []byte, error) {
	hdr := make([]byte, 2)
	if _, err := io.ReadFull(w.br, hdr); err != nil {
		return 0, nil, err
	}
	op := hdr[0] & 0x0f
	masked := (hdr[1] & 0x80) != 0
	length := uint64(hdr[1] & 0x7f)
	if length == 126 {
		ext := make([]byte, 2)
		if _, err := io.ReadFull(w.br, ext); err != nil {
			return 0, nil, err
		}
		length = uint64(binary.BigEndian.Uint16(ext))
	} else if length == 127 {
		ext := make([]byte, 8)
		if _, err := io.ReadFull(w.br, ext); err != nil {
			return 0, nil, err
		}
		length = binary.BigEndian.Uint64(ext)
	}
	if length > 512*1024 {
		return 0, nil, io.ErrShortBuffer
	}
	var mask [4]byte
	if masked {
		if _, err := io.ReadFull(w.br, mask[:]); err != nil {
			return 0, nil, err
		}
	}
	data := make([]byte, length)
	if _, err := io.ReadFull(w.br, data); err != nil {
		return 0, nil, err
	}
	if masked {
		for i := range data {
			data[i] ^= mask[i%4]
		}
	}
	return op, data, nil
}

type client struct {
	ws   *wsConn
	subs map[string][]map[string]any
}

type relay struct {
	mu      sync.Mutex
	events  []Event
	clients map[*client]bool
}

func matches(ev Event, f map[string]any) bool {
	if ids, ok := f["ids"].([]any); ok && !containsAny(ids, ev.ID) {
		return false
	}
	if authors, ok := f["authors"].([]any); ok && !containsAny(authors, ev.Pubkey) {
		return false
	}
	if kinds, ok := f["kinds"].([]any); ok {
		found := false
		for _, k := range kinds {
			if kf, ok := k.(float64); ok && int(kf) == ev.Kind {
				found = true
				break
			}
		}
		if !found {
			return false
		}
	}
	if since, ok := f["since"].(float64); ok && ev.CreatedAt < int64(since) {
		return false
	}
	if until, ok := f["until"].(float64); ok && ev.CreatedAt > int64(until) {
		return false
	}
	for k, v := range f {
		if !strings.HasPrefix(k, "#") {
			continue
		}
		want, ok := v.([]any)
		if !ok {
			continue
		}
		tagKey := k[1:]
		matched := false
		for _, tag := range ev.Tags {
			if len(tag) >= 2 && tag[0] == tagKey && containsAny(want, tag[1]) {
				matched = true
				break
			}
		}
		if !matched {
			return false
		}
	}
	return true
}

func containsAny(list []any, target string) bool {
	for _, x := range list {
		if s, ok := x.(string); ok && s == target {
			return true
		}
	}
	return false
}

func (r *relay) storeLocked(ev Event) {
	if ev.Kind >= 20000 && ev.Kind < 30000 {
		return
	}
	for _, x := range r.events {
		if x.ID == ev.ID {
			return
		}
	}
	if ev.Kind >= 30000 && ev.Kind < 40000 {
		dVal := ""
		for _, t := range ev.Tags {
			if len(t) >= 2 && t[0] == "d" {
				dVal = t[1]
				break
			}
		}
		for i, x := range r.events {
			if x.Kind == ev.Kind && x.Pubkey == ev.Pubkey {
				xd := ""
				for _, t := range x.Tags {
					if len(t) >= 2 && t[0] == "d" {
						xd = t[1]
						break
					}
				}
				if xd == dVal {
					if ev.CreatedAt >= x.CreatedAt {
						r.events[i] = ev
					}
					return
				}
			}
		}
	}
	r.events = append(r.events, ev)
}

func (r *relay) serveWS(w http.ResponseWriter, req *http.Request) {
	key := req.Header.Get("Sec-WebSocket-Key")
	if key == "" {
		w.Header().Set("Content-Type", "application/json")
		w.Write([]byte(`{"name":"freeman-test-relay-go","supported_nips":[1,9,17,40,47,99]}`))
		return
	}
	hj, ok := w.(http.Hijacker)
	if !ok {
		http.Error(w, "hijack unsupported", 500)
		return
	}
	conn, rw, err := hj.Hijack()
	if err != nil {
		return
	}
	sum := sha1.Sum([]byte(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"))
	accept := base64.StdEncoding.EncodeToString(sum[:])
	fmt.Fprintf(rw, "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: %s\r\n\r\n", accept)
	rw.Flush()

	c := &client{ws: &wsConn{Conn: conn, br: rw.Reader}, subs: map[string][]map[string]any{}}
	r.mu.Lock()
	r.clients[c] = true
	r.mu.Unlock()
	defer func() {
		r.mu.Lock()
		delete(r.clients, c)
		r.mu.Unlock()
		conn.Close()
	}()

	for {
		op, payload, err := c.ws.readFrame()
		if err != nil || op == 8 {
			return
		}
		if op == 9 { // ping -> pong
			c.ws.mu.Lock()
			conn.Write([]byte{0x8a, 0})
			c.ws.mu.Unlock()
			continue
		}
		if op != 1 {
			continue
		}
		var raw []json.RawMessage
		if json.Unmarshal(payload, &raw) != nil || len(raw) < 2 {
			continue
		}
		var kindStr string
		if json.Unmarshal(raw[0], &kindStr) != nil {
			continue
		}
		switch kindStr {
		case "EVENT":
			var ev Event
			if json.Unmarshal(raw[1], &ev) != nil {
				continue
			}
			r.mu.Lock()
			r.storeLocked(ev)
			targets := make([]struct {
				c     *client
				subID string
			}, 0)
			for cl := range r.clients {
				for sid, flts := range cl.subs {
					for _, f := range flts {
						if matches(ev, f) {
							targets = append(targets, struct {
								c     *client
								subID string
							}{cl, sid})
							break
						}
					}
				}
			}
			r.mu.Unlock()
			okMsg, _ := json.Marshal([]any{"OK", ev.ID, true, ""})
			_ = c.ws.sendText(okMsg)
			for _, t := range targets {
				evMsg, _ := json.Marshal([]any{"EVENT", t.subID, ev})
				_ = t.c.ws.sendText(evMsg)
			}
		case "REQ":
			var sid string
			if json.Unmarshal(raw[1], &sid) != nil {
				continue
			}
			flts := make([]map[string]any, 0, len(raw)-2)
			for _, fraw := range raw[2:] {
				var fm map[string]any
				if json.Unmarshal(fraw, &fm) == nil {
					flts = append(flts, fm)
				}
			}
			r.mu.Lock()
			c.subs[sid] = flts
			var matched []Event
			for _, ev := range r.events {
				for _, f := range flts {
					if matches(ev, f) {
						matched = append(matched, ev)
						break
					}
				}
			}
			r.mu.Unlock()
			for _, ev := range matched {
				evMsg, _ := json.Marshal([]any{"EVENT", sid, ev})
				_ = c.ws.sendText(evMsg)
			}
			eose, _ := json.Marshal([]any{"EOSE", sid})
			_ = c.ws.sendText(eose)
		case "CLOSE":
			var sid string
			if json.Unmarshal(raw[1], &sid) == nil {
				r.mu.Lock()
				delete(c.subs, sid)
				r.mu.Unlock()
			}
		}
	}
}

func main() {
	port := flag.Int("port", 0, "TCP port to listen on (0 for ephemeral)")
	flag.Parse()
	ln, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", *port))
	if err != nil {
		panic(err)
	}
	r := &relay{clients: map[*client]bool{}}
	actualPort := ln.Addr().(*net.TCPAddr).Port
	out, _ := json.Marshal(map[string]any{
		"ready": true,
		"port":  actualPort,
		"url":   fmt.Sprintf("ws://127.0.0.1:%d", actualPort),
	})
	fmt.Println(string(out))
	_ = http.Serve(ln, http.HandlerFunc(r.serveWS))
}
