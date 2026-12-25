// Package host runs Freeman Market as a Sol app: it serves the same static app the website has, and does for its page
// what a page on an Anchor may not do itself. It holds no keys and signs nothing.
package host

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"mime"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"strings"

	"github.com/apv022/sol/sdk/go/sol"
)

// AppID is this app's name in Sol. It has to match the repository, which is where Sol looks for updates.
const AppID = "freemanmarket"

const maxBackup = 24 << 20

type file struct {
	body, gz []byte
	typ, tag string
}

// Host is the app's web handler.
type Host struct {
	api     sol.API
	who     sol.WhoAmI
	version string
	data    string
	files   map[string]*file
	market  *Market
	bridge  *bridge
	mux     *http.ServeMux
}

// New prepares the app. web holds the built static app, dataDir is the app's own folder on this device.
func New(ctx context.Context, api sol.API, web fs.FS, version, dataDir string) (*Host, error) {
	who, err := api.WhoAmI(ctx)
	if err != nil {
		return nil, err
	}
	h := &Host{api: api, who: who, version: version, data: dataDir}
	if h.files, err = load(web); err != nil {
		return nil, err
	}
	if h.market, err = NewMarket(ctx, api, who.Person.ID, dataDir); err != nil {
		return nil, err
	}
	h.bridge = &bridge{market: h.market, sessions: map[string]*session{}}
	m := http.NewServeMux()
	m.HandleFunc("GET /sol/info", h.info)
	m.HandleFunc("GET /sol/stream", h.bridge.stream)
	m.HandleFunc("POST /sol/send", h.bridge.send)
	m.HandleFunc("POST /sol/fetch", fetch)
	m.HandleFunc("GET /sol/media", media)
	m.HandleFunc("GET /sol/blob", h.getBlob)
	m.HandleFunc("POST /sol/blob", h.putBlob)
	m.HandleFunc("GET /sol/people", h.people)
	m.HandleFunc("POST /sol/people", h.show)
	m.HandleFunc("GET /sol/backup", h.getBackup)
	m.HandleFunc("POST /sol/backup", h.putBackup)
	m.HandleFunc("GET /sol/", http.NotFound)
	m.HandleFunc("GET /", h.static)
	h.mux = m
	return h, nil
}

// ServeHTTP lets in the owner's own devices and nobody else. Sharing the market feed also lets a contact ask for this
// page, and the page would be the owner's, so contacts only ever get to bring mail.
func (h *Host) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if sol.IsStream(r) {
		if r.URL.Path == mailPath {
			h.market.ServeMail(w, r)
			return
		}
		sol.WriteError(w, sol.Errorf("not_found", "no such stream"))
		return
	}
	who := sol.CallerOf(r)
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Referrer-Policy", "no-referrer")
	if !who.Self || who.IsAgent() || who.App != "" || (who.Person != "" && who.Person != h.who.Person.ID) {
		http.Error(w, "This is somebody's own Freeman Market. Install Freeman Market in your Sol to see what they share with you.", http.StatusForbidden)
		return
	}
	if strings.HasPrefix(r.URL.Path, "/sol/") {
		if s := r.Header.Get("Sec-Fetch-Site"); s != "" && s != "same-origin" {
			http.Error(w, "not from here", http.StatusForbidden)
			return
		}
		// Another site can't set this header without asking first, and nobody answers yes.
		if r.Method != http.MethodGet && r.Header.Get("X-Freeman") != "1" {
			http.Error(w, "not from here", http.StatusForbidden)
			return
		}
	}
	h.mux.ServeHTTP(w, r)
}

func load(web fs.FS) (map[string]*file, error) {
	out := map[string]*file{}
	err := fs.WalkDir(web, ".", func(p string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() || strings.HasPrefix(path.Base(p), ".") {
			return err
		}
		b, err := fs.ReadFile(web, p)
		if err != nil {
			return err
		}
		switch p {
		case "index.html":
			b = bytes.Replace(b, []byte(`<html lang="en"`), []byte(`<html lang="en" data-host="sol"`), 1)
			b = bytes.Replace(b, []byte(`href="./manifest.webmanifest"`), []byte(`href="/_sol/manifest.webmanifest"`), 1)
			if !bytes.Contains(b, []byte(`data-host="sol"`)) || !bytes.Contains(b, []byte(`/_sol/manifest.webmanifest`)) {
				return errors.New("index.html is not the page this host knows")
			}
		case "sw.js":
			b = bytes.Replace(b, []byte("const HOSTED = false"), []byte("const HOSTED = true"), 1)
			if !bytes.Contains(b, []byte("const HOSTED = true")) {
				return errors.New("sw.js is not the worker this host knows")
			}
		}
		f := &file{body: b, typ: contentType(p)}
		sum := sha256.Sum256(b)
		f.tag = `"` + hex.EncodeToString(sum[:12]) + `"`
		if strings.HasPrefix(f.typ, "text/") || strings.Contains(f.typ, "json") {
			var z bytes.Buffer
			zw, _ := gzip.NewWriterLevel(&z, gzip.BestCompression)
			_, _ = zw.Write(b)
			_ = zw.Close()
			f.gz = z.Bytes()
		}
		out["/"+p] = f
		return nil
	})
	if err == nil && out["/index.html"] == nil {
		err = errors.New("this build holds no app: run sol/build.sh")
	}
	return out, err
}

func contentType(p string) string {
	switch path.Ext(p) {
	case ".js":
		return "text/javascript; charset=utf-8"
	case ".webp":
		return "image/webp"
	case ".webmanifest":
		return "application/manifest+json"
	case ".txt":
		return "text/plain; charset=utf-8"
	}
	if t := mime.TypeByExtension(path.Ext(p)); t != "" {
		return t
	}
	return "application/octet-stream"
}

func (h *Host) static(w http.ResponseWriter, r *http.Request) {
	p := r.URL.Path
	if p == "/" {
		p = "/index.html"
	}
	f := h.files[p]
	if f == nil {
		http.NotFound(w, r)
		return
	}
	hd := w.Header()
	hd.Set("Content-Type", f.typ)
	hd.Set("Cache-Control", "no-cache")
	hd.Set("ETag", f.tag)
	if r.Header.Get("If-None-Match") == f.tag {
		w.WriteHeader(http.StatusNotModified)
		return
	}
	body := f.body
	if f.gz != nil && strings.Contains(r.Header.Get("Accept-Encoding"), "gzip") {
		hd.Set("Content-Encoding", "gzip")
		hd.Set("Vary", "Accept-Encoding")
		body = f.gz
	}
	_, _ = w.Write(body)
}

func answer(w http.ResponseWriter, v any, err error) {
	w.Header().Set("Cache-Control", "no-store")
	if err != nil {
		sol.WriteError(w, err)
		return
	}
	sol.WriteJSON(w, http.StatusOK, v)
}

func (h *Host) info(w http.ResponseWriter, _ *http.Request) {
	answer(w, map[string]any{"person": h.who.Person.ID, "name": h.who.Person.DisplayName(), "device": h.who.Device.Name, "version": h.version}, nil)
}

func (h *Host) people(w http.ResponseWriter, r *http.Request) {
	list, err := h.market.People(r.Context())
	answer(w, map[string]any{"people": list}, err)
}

func (h *Host) show(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Person string `json:"person"`
		On     bool   `json:"on"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4096)).Decode(&in); err != nil || in.Person == "" {
		answer(w, nil, sol.Errorf("bad_request", "who?"))
		return
	}
	answer(w, map[string]any{"ok": true}, h.market.Show(r.Context(), in.Person, in.On))
}

// ---- pictures and videos kept on Sol ----

var solMedia = regexp.MustCompile(`^sol:([a-zA-Z0-9]{1,128})/(sha256:[0-9a-f]{64})$`)

func (h *Host) putBlob(w http.ResponseWriter, r *http.Request) {
	b, err := h.api.PutBlob(r.Context(), http.MaxBytesReader(w, r.Body, maxUpload), "listing photo")
	answer(w, map[string]any{"url": "sol:" + h.who.Person.ID + "/" + b.Hash}, err)
}

func (h *Host) getBlob(w http.ResponseWriter, r *http.Request) {
	m := solMedia.FindStringSubmatch(r.URL.Query().Get("u"))
	if m == nil {
		http.NotFound(w, r)
		return
	}
	o := sol.BlobOptions{}
	if m[1] != h.who.Person.ID {
		o.From = m[1]
	}
	st, err := h.api.StatBlob(r.Context(), m[2], o)
	if err != nil || st.Size <= 0 {
		http.NotFound(w, r)
		return
	}
	rs := &blobReader{ctx: r.Context(), api: h.api, hash: m[2], from: o.From, size: st.Size}
	defer rs.close()
	first := make([]byte, min(512, st.Size))
	if _, err := io.ReadFull(rs, first); err != nil {
		http.NotFound(w, r)
		return
	}
	typ := mediaType(first, "")
	if typ == "" {
		http.NotFound(w, r)
		return
	}
	hd := w.Header()
	hd.Set("Content-Type", typ)
	hd.Set("Cache-Control", "private, max-age=31536000, immutable")
	hd.Set("Content-Security-Policy", "default-src 'none'; sandbox")
	http.ServeContent(w, r, "", noTime, rs)
}

// ---- a sealed backup, kept on this device ----

func (h *Host) backupFile() string { return filepath.Join(h.data, "backup.freeman") }

func (h *Host) getBackup(w http.ResponseWriter, _ *http.Request) {
	b, err := os.ReadFile(h.backupFile())
	if errors.Is(err, fs.ErrNotExist) {
		err = sol.Errorf("not_found", "no backup here")
	}
	if err != nil {
		answer(w, nil, err)
		return
	}
	at := int64(0)
	if st, err := os.Stat(h.backupFile()); err == nil {
		at = st.ModTime().Unix()
	}
	answer(w, map[string]any{"at": at, "file": string(b)}, nil)
}

func (h *Host) putBackup(w http.ResponseWriter, r *http.Request) {
	b, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxBackup))
	var shape struct {
		Freeman int    `json:"freeman_backup"`
		Lock    string `json:"lock"`
	}
	if err != nil || json.Unmarshal(b, &shape) != nil || shape.Freeman < 1 || !strings.HasPrefix(shape.Lock, "ncryptsec1") {
		answer(w, nil, sol.Errorf("bad_request", "that isn't a locked Freeman backup")) // nothing readable is ever kept here
		return
	}
	if old, err := os.ReadFile(h.backupFile()); err == nil {
		_ = writeFile(h.backupFile()+".before", old)
	}
	answer(w, map[string]any{"ok": true}, writeFile(h.backupFile(), b))
}
