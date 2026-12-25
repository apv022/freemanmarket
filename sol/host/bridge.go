package host

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"sync"
	"time"

	"github.com/coder/websocket"
)

// Sol lets an app's page talk to its own origin and nowhere else, and a paired phone's connection carries no
// WebSockets. So the page's relay connections run from here: one event stream down (/sol/stream), ordinary posts up
// (/sol/send). To the page each one looks like the WebSocket it asked for.
const (
	maxConns    = 48
	maxSessions = 64
	maxFrame    = 300 << 10
	queueLen    = 512
	maxSend     = 2 << 20
)

type frame struct {
	C int    `json:"c"`
	T string `json:"t"` // open, msg, close, ready
	D string `json:"d,omitempty"`
}

type request struct {
	C   int    `json:"c"`
	Op  string `json:"op"` // open, msg, close
	URL string `json:"url,omitempty"`
	Own bool   `json:"own,omitempty"`
	D   string `json:"d,omitempty"`
}

type session struct {
	out    chan frame
	ctx    context.Context
	cancel context.CancelFunc
	mu     sync.Mutex
	conns  map[int]*conn
}

type conn struct {
	in     chan string
	cancel context.CancelFunc
}

type bridge struct {
	market   *Market
	mu       sync.Mutex
	sessions map[string]*session
}

var sessionID = regexp.MustCompile(`^[0-9a-f]{32}$`)

// emit waits for the page to read, which in turn slows the relay down instead of filling memory.
func (s *session) emit(f frame) bool {
	select {
	case s.out <- f:
		return true
	case <-s.ctx.Done():
		return false
	}
}

func (b *bridge) stream(w http.ResponseWriter, r *http.Request) {
	id := r.URL.Query().Get("s")
	if !sessionID.MatchString(id) {
		http.Error(w, "bad session", http.StatusBadRequest)
		return
	}
	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()
	s := &session{out: make(chan frame, queueLen), ctx: ctx, cancel: cancel, conns: map[int]*conn{}}
	b.mu.Lock()
	if _, taken := b.sessions[id]; taken || len(b.sessions) >= maxSessions {
		b.mu.Unlock()
		http.Error(w, "too many pages are open", http.StatusTooManyRequests)
		return
	}
	b.sessions[id] = s
	b.mu.Unlock()
	defer func() {
		b.mu.Lock()
		delete(b.sessions, id)
		b.mu.Unlock()
	}()
	h := w.Header()
	h.Set("Content-Type", "text/event-stream")
	h.Set("Cache-Control", "no-store")
	h.Set("X-Accel-Buffering", "no")
	rc := http.NewResponseController(w)
	write := func(f frame) bool {
		j, _ := json.Marshal(f)
		_, err := fmt.Fprintf(w, "data: %s\n\n", j)
		return err == nil
	}
	if !write(frame{T: "ready"}) || rc.Flush() != nil {
		return
	}
	beat := time.NewTicker(15 * time.Second)
	defer beat.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-beat.C: // a real frame, so the page can tell a dead connection from a quiet one
			if !write(frame{T: "beat"}) {
				return
			}
		case f := <-s.out:
			for ok := true; ok; {
				if !write(f) {
					return
				}
				select {
				case f = <-s.out:
				default:
					ok = false
				}
			}
		}
		if rc.Flush() != nil {
			return
		}
	}
}

func (b *bridge) send(w http.ResponseWriter, r *http.Request) {
	var in struct {
		S string    `json:"s"`
		F []request `json:"f"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, maxSend)).Decode(&in); err != nil {
		http.Error(w, "bad request", http.StatusBadRequest)
		return
	}
	b.mu.Lock()
	s := b.sessions[in.S]
	b.mu.Unlock()
	if s == nil {
		http.Error(w, "that stream has ended", http.StatusGone)
		return
	}
	for _, f := range in.F {
		s.mu.Lock()
		c := s.conns[f.C]
		switch f.Op {
		case "open":
			if c != nil || f.C <= 0 {
				break
			}
			if len(s.conns) >= maxConns {
				s.mu.Unlock()
				s.emit(frame{C: f.C, T: "close", D: "too many connections"})
				continue
			}
			ctx, cancel := context.WithCancel(s.ctx)
			c = &conn{in: make(chan string, 256), cancel: cancel}
			s.conns[f.C] = c
			go b.run(ctx, s, f, c)
		case "msg":
			if c != nil {
				select {
				case c.in <- f.D:
				default:
					c.cancel() // the relay stopped reading long ago
				}
			}
		case "close":
			if c != nil {
				c.cancel()
			}
		}
		s.mu.Unlock()
	}
	w.WriteHeader(http.StatusNoContent)
}

func (b *bridge) run(ctx context.Context, s *session, f request, c *conn) {
	var err error
	if f.URL == SolRelay {
		err = b.sol(ctx, s, f.C, c)
	} else {
		err = relay(ctx, s, f, c)
	}
	why := "closed"
	if err != nil && ctx.Err() == nil {
		why = plain(err)
	}
	c.cancel()
	s.mu.Lock()
	delete(s.conns, f.C)
	s.mu.Unlock()
	s.emit(frame{C: f.C, T: "close", D: why})
}

// plain turns a network error into a few words that name no address.
func plain(err error) string {
	var ce websocket.CloseError
	switch {
	case errors.Is(err, errPrivate):
		return errPrivate.Error()
	case errors.As(err, &ce):
		return "the relay closed the connection"
	case errors.Is(err, context.DeadlineExceeded):
		return "no answer in time"
	}
	return "could not connect"
}

func relay(ctx context.Context, s *session, f request, c *conn) error {
	u, err := url.Parse(f.URL)
	if err != nil || (u.Scheme != "ws" && u.Scheme != "wss") {
		return errors.New("not a relay address")
	}
	if err := allowed(u, f.Own); err != nil {
		return err
	}
	dialCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
	hc := client(f.Own)
	defer hc.CloseIdleConnections()
	ws, _, err := websocket.Dial(dialCtx, u.String(), &websocket.DialOptions{HTTPClient: hc, CompressionMode: websocket.CompressionDisabled})
	cancel()
	if err != nil {
		return err
	}
	defer ws.CloseNow()
	ws.SetReadLimit(maxFrame)
	if !s.emit(frame{C: f.C, T: "open"}) {
		return nil
	}
	ctx, stop := context.WithCancel(ctx)
	defer stop()
	go func() {
		defer stop()
		beat := time.NewTicker(30 * time.Second)
		defer beat.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case m := <-c.in:
				wc, cancel := context.WithTimeout(ctx, 20*time.Second)
				err := ws.Write(wc, websocket.MessageText, []byte(m))
				cancel()
				if err != nil {
					return
				}
			case <-beat.C:
				pc, cancel := context.WithTimeout(ctx, 20*time.Second)
				err := ws.Ping(pc)
				cancel()
				if err != nil {
					return
				}
			}
		}
	}()
	for {
		typ, m, err := ws.Read(ctx)
		if err != nil {
			return err
		}
		if typ == websocket.MessageText && !s.emit(frame{C: f.C, T: "msg", D: string(m)}) {
			return nil
		}
	}
}

// sol answers the page's questions about the Sol market the way a relay would (NIP-01).
func (b *bridge) sol(ctx context.Context, s *session, id int, c *conn) error {
	say := func(v ...any) bool {
		j, _ := json.Marshal(v)
		return s.emit(frame{C: id, T: "msg", D: string(j)})
	}
	subs := map[string]*listener{}
	defer func() {
		for _, l := range subs {
			b.market.unlisten(l)
		}
	}()
	if !s.emit(frame{C: id, T: "open"}) {
		return nil
	}
	for {
		var raw string
		select {
		case <-ctx.Done():
			return nil
		case raw = <-c.in:
		}
		var m []json.RawMessage
		var kind, name string
		if json.Unmarshal([]byte(raw), &m) != nil || len(m) < 2 || json.Unmarshal(m[0], &kind) != nil {
			continue
		}
		switch kind {
		case "EVENT":
			var ev struct{ ID string }
			_ = json.Unmarshal(m[1], &ev)
			var extra json.RawMessage
			if len(m) > 2 {
				extra = m[2]
			}
			note, err := b.market.publish(ctx, m[1], extra)
			if err != nil {
				note = err.Error()
			}
			say("OK", ev.ID, err == nil, note)
		case "REQ":
			_ = json.Unmarshal(m[1], &name)
			var fs []Filter
			for _, x := range m[2:] {
				var f Filter
				if json.Unmarshal(x, &f) == nil {
					fs = append(fs, f)
				}
			}
			if old := subs[name]; old != nil {
				b.market.unlisten(old)
			}
			l := &listener{filters: fs, send: func(e *stored) { say("EVENT", name, json.RawMessage(e.raw)) }}
			b.market.listen(l) // before looking, so nothing is missed. The page drops what it gets twice.
			subs[name] = l
			for _, e := range b.market.query(fs) {
				if !say("EVENT", name, json.RawMessage(e.raw)) {
					return nil
				}
			}
			say("EOSE", name)
		case "CLOSE":
			_ = json.Unmarshal(m[1], &name)
			if l := subs[name]; l != nil {
				b.market.unlisten(l)
				delete(subs, name)
			}
		}
	}
}

// ---- web requests ----

const (
	maxAnswer = 4 << 20
	maxUpload = 210 << 20
	maxMedia  = 210 << 20
)

// passed on in each direction; everything else, cookies above all, stays behind
var upHeaders = []string{"Accept", "Authorization", "Content-Type", "X-SHA-256"}

// fetch makes one web request for the page: prices, Lightning addresses, the chain, photo uploads.
func fetch(w http.ResponseWriter, r *http.Request) {
	own := r.Header.Get("X-Up-Own") == "1"
	method := r.Header.Get("X-Up-Method")
	u, err := url.Parse(r.Header.Get("X-Up-Url")) // in a header, so no log of addresses ever holds it
	if err != nil || (u.Scheme != "https" && u.Scheme != "http") || allowed(u, own) != nil {
		http.Error(w, "not an address this can fetch", http.StatusBadRequest)
		return
	}
	if method != http.MethodGet && (own || (method != http.MethodPut && method != http.MethodPost && method != http.MethodHead)) {
		http.Error(w, "method not allowed", http.StatusBadRequest)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Minute)
	defer cancel()
	var body io.Reader
	if method == http.MethodPut || method == http.MethodPost {
		body = http.MaxBytesReader(w, r.Body, maxUpload)
	}
	req, err := http.NewRequestWithContext(ctx, method, u.String(), body)
	if err != nil {
		http.Error(w, "not an address this can fetch", http.StatusBadRequest)
		return
	}
	if body != nil {
		req.ContentLength = r.ContentLength
	}
	for _, k := range upHeaders {
		if v := r.Header.Get("X-Up-" + k); v != "" {
			req.Header.Set(k, v)
		}
	}
	req.Header.Set("User-Agent", "")
	hc := client(own)
	defer hc.CloseIdleConnections()
	res, err := hc.Do(req)
	if err != nil {
		http.Error(w, plain(err), http.StatusBadGateway)
		return
	}
	defer res.Body.Close()
	h := w.Header()
	h.Set("Content-Type", "application/octet-stream") // never anything a browser would run or show
	h.Set("Cache-Control", "no-store")
	h.Set("X-Up-Status", fmt.Sprint(res.StatusCode))
	h.Set("X-Up-Type", res.Header.Get("Content-Type"))
	w.WriteHeader(http.StatusOK)
	_, _ = io.Copy(w, io.LimitReader(res.Body, maxAnswer))
}

var mediaTypes = []string{"image/png", "image/jpeg", "image/gif", "image/webp", "image/avif", "video/mp4", "video/webm", "video/quicktime"}

// media shows a picture or video from the web. Only those types: an SVG or a web page never gets through.
func media(w http.ResponseWriter, r *http.Request) {
	u, err := url.Parse(r.URL.Query().Get("url"))
	if err != nil || u.Scheme != "https" || allowed(u, false) != nil {
		http.NotFound(w, r)
		return
	}
	req, err := http.NewRequestWithContext(r.Context(), http.MethodGet, u.String(), nil)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	if v := r.Header.Get("Range"); v != "" {
		req.Header.Set("Range", v)
	}
	req.Header.Set("User-Agent", "")
	hc := client(false)
	defer hc.CloseIdleConnections()
	res, err := hc.Do(req)
	if err != nil {
		http.Error(w, plain(err), http.StatusBadGateway)
		return
	}
	defer res.Body.Close()
	if (res.StatusCode != http.StatusOK && res.StatusCode != http.StatusPartialContent) || res.ContentLength > maxMedia {
		http.NotFound(w, r)
		return
	}
	first := make([]byte, 512)
	n, _ := io.ReadFull(res.Body, first)
	typ := mediaType(first[:n], res.Header.Get("Content-Type"))
	if typ == "" {
		http.NotFound(w, r)
		return
	}
	h := w.Header()
	h.Set("Content-Type", typ)
	h.Set("Cache-Control", "private, max-age=604800")
	h.Set("Content-Security-Policy", "default-src 'none'; sandbox")
	for _, k := range []string{"Content-Length", "Content-Range", "Accept-Ranges"} {
		if v := res.Header.Get(k); v != "" {
			h.Set(k, v)
		}
	}
	w.WriteHeader(res.StatusCode)
	if _, err := w.Write(first[:n]); err == nil {
		_, _ = io.Copy(w, io.LimitReader(res.Body, maxMedia))
	}
}

// mediaType goes by the bytes. A later part of a video has none to go by, so there the server's word has to do.
func mediaType(first []byte, said string) string {
	typ := http.DetectContentType(first)
	if len(first) >= 12 && string(first[4:8]) == "ftyp" {
		switch string(first[8:12]) {
		case "avif", "avis":
			typ = "image/avif"
		case "qt  ":
			typ = "video/quicktime"
		default:
			typ = "video/mp4"
		}
	}
	if slices.Contains(mediaTypes, typ) {
		return typ
	}
	if typ == "application/octet-stream" && len(said) > 6 && said[:6] == "video/" && slices.Contains(mediaTypes, said) {
		return said
	}
	return ""
}
