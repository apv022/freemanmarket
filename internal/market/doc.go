package market

import (
	"bytes"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

// Public documents are the only things that travel between peers by gossip. Each one is
// signed by its author; a peer can relay a document but can never change it. For a given
// (kind, author, id) the highest revision wins, and a deleted listing stays deleted.

const (
	KindListing = "listing"
	KindProfile = "profile"

	StatusAvailable = "available"
	StatusReserved  = "reserved"
	StatusSold      = "sold"
	StatusArchived  = "archived" // withdrawn by the seller; can be republished
	StatusDeleted   = "deleted"  // final; the tombstone is kept so the listing never comes back

	maxDocBytes = 32 << 10
)

var (
	Categories = []string{"electronics", "computers", "phones", "furniture", "home", "clothing", "books", "music", "sports", "tools", "vehicles", "toys", "art", "garden", "free", "other"}
	Conditions = []string{"new", "like new", "good", "fair", "for parts"}

	hex64   = regexp.MustCompile(`^[0-9a-f]{64}$`)
	idRe    = regexp.MustCompile(`^[0-9a-f]{16,32}$`)
	priceRe = regexp.MustCompile(`^[0-9]{1,12}(\.[0-9]{1,12})?$`)
	unitRe  = regexp.MustCompile(`^[A-Za-z]{0,8}$`)
)

// Doc is a signed public document.
type Doc struct {
	Kind   string          `json:"kind"`
	Author string          `json:"author"`
	ID     string          `json:"id"`
	Rev    uint64          `json:"rev"`
	Time   int64           `json:"time"` // unix milliseconds
	Body   json.RawMessage `json:"body"`
	Sig    string          `json:"sig"`
}

// Key identifies the document across revisions.
func (d *Doc) Key() string { return d.Kind + "/" + d.Author + "/" + d.ID }

// ListingBody is the public content of a listing. Archived and deleted listings carry only
// their status: the content is withdrawn from the network.
type ListingBody struct {
	Mode     string `json:"mode,omitempty"`
	Stock    int    `json:"stock,omitempty"`
	Expected int    `json:"expected,omitempty"`
	Terms    string `json:"terms,omitempty"`
	Variant  string `json:"variant,omitempty"`

	Status      string   `json:"status"`
	Title       string   `json:"title,omitempty"`
	Description string   `json:"description,omitempty"`
	Category    string   `json:"category,omitempty"`
	Condition   string   `json:"condition,omitempty"`
	Price       string   `json:"price,omitempty"`
	PriceUnit   string   `json:"price_unit,omitempty"`
	Area        string   `json:"area,omitempty"` // approximate pickup area, never an exact address
	Photos      []string `json:"photos,omitempty"`
	Accepts     []string `json:"accepts,omitempty"` // currency codes the seller takes for this item
	Created     int64    `json:"created,omitempty"`
}

// ProfileBody is a seller's public profile.
type ProfileBody struct {
	Name         string `json:"name"`
	Bio          string `json:"bio,omitempty"`
	Area         string `json:"area,omitempty"`
	Endpoint     string `json:"endpoint,omitempty"` // where peers reach this node
	BoxKey       string `json:"box_key"`            // X25519 key for direct messages
	Discoverable bool   `json:"discoverable"`       // may be shared with other peers
}

func compactJSON(b []byte) ([]byte, error) {
	var buf bytes.Buffer
	if err := json.Compact(&buf, b); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

func (d *Doc) signingBytes() []byte {
	h := sha256.Sum256(d.Body)
	return []byte(fmt.Sprintf("freemanmarket/doc/v1\n%s\n%s\n%s\n%d\n%d\n%x", d.Kind, d.Author, d.ID, d.Rev, d.Time, h))
}

// SignDoc builds and signs a document.
func SignDoc(id *Identity, kind, docID string, rev uint64, body any) (*Doc, error) {
	raw, err := json.Marshal(body)
	if err != nil {
		return nil, err
	}
	d := &Doc{Kind: kind, Author: id.Pub(), ID: docID, Rev: rev, Time: time.Now().UnixMilli(), Body: raw}
	d.Sig = hex.EncodeToString(ed25519.Sign(id.Sign, d.signingBytes()))
	if err := d.Verify(); err != nil {
		return nil, err
	}
	return d, nil
}

var (
	ErrBadSig     = errors.New("bad signature")
	ErrStale      = errors.New("stale revision")
	ErrTombstoned = errors.New("listing was deleted by its seller")
	ErrBlocked    = errors.New("author is blocked")
	ErrNotOwner   = errors.New("only the seller who signed a listing can change it")
)

// Verify checks the signature and that the body is well formed for its kind.
func (d *Doc) Verify() error {
	if len(d.Body) > maxDocBytes {
		return errors.New("document too large")
	}
	if !hex64.MatchString(d.Author) {
		return errors.New("bad author key")
	}
	body, err := compactJSON(d.Body)
	if err != nil {
		return fmt.Errorf("bad body: %w", err)
	}
	d.Body = body
	sig, err := hex.DecodeString(d.Sig)
	if err != nil || len(sig) != ed25519.SignatureSize {
		return ErrBadSig
	}
	pub, _ := hex.DecodeString(d.Author)
	if !ed25519.Verify(ed25519.PublicKey(pub), d.signingBytes(), sig) {
		return ErrBadSig
	}
	if d.Rev == 0 {
		return errors.New("revision must start at 1")
	}
	if d.Time > time.Now().Add(10*time.Minute).UnixMilli() {
		return errors.New("document dated in the future")
	}
	switch d.Kind {
	case KindListing:
		if !idRe.MatchString(d.ID) {
			return errors.New("bad listing id")
		}
		var b ListingBody
		if err := strictUnmarshal(d.Body, &b); err != nil {
			return err
		}
		return b.Validate()
	case KindProfile:
		if d.ID != "profile" {
			return errors.New("bad profile id")
		}
		var b ProfileBody
		if err := strictUnmarshal(d.Body, &b); err != nil {
			return err
		}
		return b.Validate()
	}
	return errors.New("unknown document kind")
}

func strictUnmarshal(b []byte, v any) error {
	dec := json.NewDecoder(bytes.NewReader(b))
	dec.DisallowUnknownFields()
	if err := dec.Decode(v); err != nil {
		return fmt.Errorf("bad body: %w", err)
	}
	return nil
}

func textOK(s string, max int, required bool) bool {
	if required && strings.TrimSpace(s) == "" {
		return false
	}
	return utf8.ValidString(s) && utf8.RuneCountInString(s) <= max
}

func contains(list []string, s string) bool {
	for _, x := range list {
		if x == s {
			return true
		}
	}
	return false
}

// Validate checks a listing body.
func (b *ListingBody) Validate() error {
	if b.Mode != "" && b.Mode != "ship" && b.Mode != "import" {
		return errors.New("choose pickup, shipping or import")
	}
	if b.Stock < 0 || b.Stock > 100000 || b.Expected < 0 || b.Expected > 100000 || !textOK(b.Terms, 800, b.Mode != "") || !textOK(b.Variant, 80, false) {
		return errors.New("check stock and include delivery terms")
	}
	if b.Status == StatusAvailable && b.Mode != "" && b.Stock == 0 && (b.Mode != "import" || b.Expected == 0) {
		return errors.New("enter available stock or an incoming batch")
	}
	if b.Mode != "import" && b.Expected != 0 || b.Mode == "" && b.Stock != 0 {
		return errors.New("check stock for this delivery option")
	}
	if !lawfulOffer(*b) {
		return errors.New("this offer conflicts with the market rules. Check the title, terms and description")
	}
	switch b.Status {
	case StatusArchived, StatusDeleted:
		if b.Mode != "" || b.Terms != "" || b.Stock != 0 || b.Expected != 0 || b.Variant != "" || b.Title != "" || b.Description != "" || len(b.Photos) > 0 || b.Area != "" || b.Price != "" {
			return errors.New("a withdrawn listing carries no content")
		}
		return nil
	case StatusAvailable, StatusReserved, StatusSold:
	default:
		return errors.New("bad status")
	}
	switch {
	case !textOK(b.Title, 120, true):
		return errors.New("title is required (up to 120 characters)")
	case !textOK(b.Description, 5000, false):
		return errors.New("description is too long")
	case !contains(Categories, b.Category):
		return errors.New("pick a category")
	case !contains(Conditions, b.Condition):
		return errors.New("pick a condition")
	case !priceRe.MatchString(b.Price):
		return errors.New("price must be a number like 25 or 0.015")
	case !unitRe.MatchString(b.PriceUnit):
		return errors.New("price unit must be letters, like CAD or XMR")
	case !textOK(b.Area, 80, true):
		return errors.New("an approximate pickup area is required (neighbourhood or town)")
	case len(b.Photos) > 8:
		return errors.New("at most 8 photos")
	case len(b.Accepts) > len(CurrencyOrder):
		return errors.New("too many currencies")
	}
	for _, p := range b.Photos {
		if !hex64.MatchString(p) {
			return errors.New("bad photo reference")
		}
	}
	seen := map[string]bool{}
	for _, c := range b.Accepts {
		if _, ok := Currencies[c]; !ok || seen[c] {
			return errors.New("bad currency " + strconv.Quote(c))
		}
		seen[c] = true
	}
	return nil
}

// Validate checks a profile body.
func (b *ProfileBody) Validate() error {
	switch {
	case !textOK(b.Name, 60, true):
		return errors.New("a display name is required (up to 60 characters)")
	case !textOK(b.Bio, 500, false):
		return errors.New("bio is too long")
	case !textOK(b.Area, 80, false):
		return errors.New("area is too long")
	case !hex64.MatchString(b.BoxKey):
		return errors.New("bad message key")
	}
	if b.Endpoint != "" {
		if err := checkEndpoint(b.Endpoint); err != nil {
			return err
		}
	}
	return nil
}

func checkEndpoint(s string) error {
	u, err := url.Parse(s)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" || len(s) > 200 || u.User != nil || (u.Path != "" && u.Path != "/") || u.RawQuery != "" {
		return errors.New("endpoint must look like http://host:port")
	}
	return nil
}
