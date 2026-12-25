package host

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/btcsuite/btcd/btcec/v2/schnorr"
)

// Event is a signed Nostr event (NIP-01).
type Event struct {
	ID        string     `json:"id"`
	Pubkey    string     `json:"pubkey"`
	CreatedAt int64      `json:"created_at"`
	Kind      int        `json:"kind"`
	Tags      [][]string `json:"tags"`
	Content   string     `json:"content"`
	Sig       string     `json:"sig"`
}

const (
	kindProfile = 0
	kindDelete  = 5
	kindWrap    = 1059
	kindListing = 30402
	kindDraft   = 30403
	kindAppData = 30078 // NIP-78: "this key belongs to this Sol person", see bindTag
	bindTag     = "freeman-sol"
)

// MaxEvent is the largest event the Sol market takes. An entry of a Sol feed holds 64 KiB.
const MaxEvent = 60 << 10

func (e *Event) tag(name string) string {
	for _, t := range e.Tags {
		if len(t) > 1 && t[0] == name {
			return t[1]
		}
	}
	return ""
}

func (e *Event) tags(name string) []string {
	var out []string
	for _, t := range e.Tags {
		if len(t) > 1 && t[0] == name {
			out = append(out, t[1])
		}
	}
	return out
}

// coord names what a newer event with the same coordinate replaces; empty for ordinary events.
func (e *Event) coord() string {
	switch {
	case e.Kind == 0 || e.Kind == 3 || (e.Kind >= 10000 && e.Kind < 20000):
		return strconv.Itoa(e.Kind) + ":" + e.Pubkey + ":"
	case e.Kind >= 30000 && e.Kind < 40000:
		return strconv.Itoa(e.Kind) + ":" + e.Pubkey + ":" + e.tag("d")
	}
	return ""
}

// newer reports whether e replaces old: the later one, and on a tie the lower id (NIP-01).
func (e *Event) newer(old *Event) bool {
	return e.CreatedAt > old.CreatedAt || (e.CreatedAt == old.CreatedAt && e.ID < old.ID)
}

func (e *Event) json() []byte {
	var b bytes.Buffer
	enc := json.NewEncoder(&b)
	enc.SetEscapeHTML(false)
	_ = enc.Encode(e)
	return bytes.TrimRight(b.Bytes(), "\n")
}

// quote writes s the way JSON.stringify does, which is what every Nostr client hashes.
func quote(b *bytes.Buffer, s string) {
	const hexd = "0123456789abcdef"
	b.WriteByte('"')
	for i := range len(s) {
		switch c := s[i]; c {
		case '"', '\\':
			b.WriteByte('\\')
			b.WriteByte(c)
		case '\n':
			b.WriteString(`\n`)
		case '\r':
			b.WriteString(`\r`)
		case '\t':
			b.WriteString(`\t`)
		case '\b':
			b.WriteString(`\b`)
		case '\f':
			b.WriteString(`\f`)
		default:
			if c < 0x20 {
				b.WriteString(`\u00`)
				b.WriteByte(hexd[c>>4])
				b.WriteByte(hexd[c&15])
			} else {
				b.WriteByte(c)
			}
		}
	}
	b.WriteByte('"')
}

func (e *Event) hash() [32]byte {
	var b bytes.Buffer
	b.WriteString("[0,")
	quote(&b, e.Pubkey)
	b.WriteString("," + strconv.FormatInt(e.CreatedAt, 10) + "," + strconv.Itoa(e.Kind) + ",[")
	for i, t := range e.Tags {
		if i > 0 {
			b.WriteByte(',')
		}
		b.WriteByte('[')
		for j, v := range t {
			if j > 0 {
				b.WriteByte(',')
			}
			quote(&b, v)
		}
		b.WriteByte(']')
	}
	b.WriteString("],")
	quote(&b, e.Content)
	b.WriteByte(']')
	return sha256.Sum256(b.Bytes())
}

var errEvent = errors.New("not a valid signed event")

// verify checks the id and the BIP-340 signature.
func (e *Event) verify() error {
	pk, err1 := hex.DecodeString(e.Pubkey)
	id, err2 := hex.DecodeString(e.ID)
	sg, err3 := hex.DecodeString(e.Sig)
	if err1 != nil || err2 != nil || err3 != nil || len(pk) != 32 || len(id) != 32 || len(sg) != 64 ||
		strings.ToLower(e.Pubkey+e.ID) != e.Pubkey+e.ID || e.Kind < 0 || e.CreatedAt < 0 {
		return errEvent
	}
	if !utf8.ValidString(e.Content) {
		return errEvent
	}
	h := e.hash()
	if !bytes.Equal(h[:], id) {
		return errEvent
	}
	key, err := schnorr.ParsePubKey(pk)
	if err != nil {
		return errEvent
	}
	sig, err := schnorr.ParseSignature(sg)
	if err != nil || !sig.Verify(h[:], key) {
		return errEvent
	}
	return nil
}

func parseEvent(raw json.RawMessage) (*Event, error) {
	if len(raw) > MaxEvent {
		return nil, errors.New("too big for the Sol market")
	}
	var e Event
	if err := json.Unmarshal(raw, &e); err != nil {
		return nil, errEvent
	}
	if e.Tags == nil {
		e.Tags = [][]string{}
	}
	if err := e.verify(); err != nil {
		return nil, err
	}
	return &e, nil
}

// boundTo returns the Sol person a key says it belongs to, signed by that key, or "".
func (e *Event) boundTo() string {
	if e.Kind != kindAppData || e.tag("d") != bindTag {
		return ""
	}
	return e.tag("sol")
}

// Filter is a NIP-01 subscription filter.
type Filter struct {
	IDs, Authors []string
	Kinds        []int
	Since, Until *int64
	Limit        *int
	Tags         map[string][]string
}

func (f *Filter) UnmarshalJSON(b []byte) error {
	var m map[string]json.RawMessage
	if err := json.Unmarshal(b, &m); err != nil {
		return err
	}
	f.Tags = map[string][]string{}
	for k, v := range m {
		var err error
		switch {
		case k == "ids":
			err = json.Unmarshal(v, &f.IDs)
		case k == "authors":
			err = json.Unmarshal(v, &f.Authors)
		case k == "kinds":
			err = json.Unmarshal(v, &f.Kinds)
		case k == "since":
			err = json.Unmarshal(v, &f.Since)
		case k == "until":
			err = json.Unmarshal(v, &f.Until)
		case k == "limit":
			err = json.Unmarshal(v, &f.Limit)
		case len(k) == 2 && k[0] == '#':
			var vals []string
			err = json.Unmarshal(v, &vals)
			f.Tags[k[1:]] = vals
		}
		if err != nil {
			return err
		}
	}
	return nil
}

func has[T comparable](list []T, v T) bool {
	for _, x := range list {
		if x == v {
			return true
		}
	}
	return false
}

func (f *Filter) matches(e *Event) bool {
	if (f.IDs != nil && !has(f.IDs, e.ID)) || (f.Authors != nil && !has(f.Authors, e.Pubkey)) || (f.Kinds != nil && !has(f.Kinds, e.Kind)) ||
		(f.Since != nil && e.CreatedAt < *f.Since) || (f.Until != nil && e.CreatedAt > *f.Until) {
		return false
	}
	for name, want := range f.Tags {
		ok := false
		for _, v := range e.tags(name) {
			if has(want, v) {
				ok = true
				break
			}
		}
		if !ok {
			return false
		}
	}
	return true
}
