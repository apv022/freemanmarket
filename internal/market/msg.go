package market

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdh"
	"crypto/ed25519"
	"crypto/hkdf"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"time"
)

// Direct messages (inquiries, reservations, meetup details, payment requests) go only to the
// other party's node, signed by the sender and encrypted to the recipient. They are never
// gossiped and never part of a public listing.

type Envelope struct {
	V       int    `json:"v"`
	From    string `json:"from"`
	To      string `json:"to"`
	Time    int64  `json:"time"`
	Nonce   string `json:"nonce"`
	CT      string `json:"ct"`
	Sig     string `json:"sig"`
	Profile *Doc   `json:"profile,omitempty"` // sender's signed profile, so the recipient can answer
}

const (
	MsgText           = "text"
	MsgReserveRequest = "reserve_request" // buyer
	MsgReserve        = "reserve"         // seller
	MsgCancel         = "cancel"          // either
	MsgSold           = "sold"            // seller
	MsgMeetup         = "meetup"          // either; private pickup details
	MsgPayRequest     = "pay_request"     // seller
	MsgPaySent        = "pay_sent"        // buyer reports sending; not proof
	MsgPayUpdate      = "pay_update"      // seller's wallet or seller says seen/confirmed/received
	MsgPayCancel      = "pay_cancel"      // either
)

type Message struct {
	ID      string   `json:"id"`
	Type    string   `json:"type"`
	Seller  string   `json:"seller"`
	Listing string   `json:"listing"`
	Buyer   string   `json:"buyer"`
	From    string   `json:"from"`
	Title   string   `json:"title,omitempty"` // listing title, for the recipient's inbox
	Text    string   `json:"text,omitempty"`
	Pay     *Payment `json:"pay,omitempty"`
	PayID   string   `json:"pay_id,omitempty"`
	State   string   `json:"state,omitempty"`
	TxID    string   `json:"txid,omitempty"`
	Confs   int      `json:"confs,omitempty"`
	Time    int64    `json:"time"`
}

// Thread is one buyer's conversation with one seller about one listing.
type Thread struct {
	Key         string              `json:"key"`
	Seller      string              `json:"seller"`
	Buyer       string              `json:"buyer"`
	Listing     string              `json:"listing"`
	Title       string              `json:"title"`
	Messages    []*Message          `json:"messages"`
	Reservation string              `json:"reservation"` // none, requested, reserved, sold, canceled
	Payments    map[string]*Payment `json:"payments"`
	Unread      int                 `json:"unread"`
	Updated     int64               `json:"updated"`
}

func ThreadKey(seller, listing, buyer string) string { return seller + "-" + listing + "-" + buyer }

func msgKey(self *Identity, peerBox []byte, a, b string) ([]byte, error) {
	pub, err := ecdh.X25519().NewPublicKey(peerBox)
	if err != nil {
		return nil, err
	}
	shared, err := self.Box.ECDH(pub)
	if err != nil {
		return nil, err
	}
	if a > b {
		a, b = b, a
	}
	return hkdf.Key(sha256.New, shared, nil, "freemanmarket/msg/v1/"+a+"/"+b, 32)
}

func envSigBytes(e *Envelope) []byte {
	return []byte(fmt.Sprintf("freemanmarket/env/v1\n%s\n%s\n%d\n%s\n%s", e.From, e.To, e.Time, e.Nonce, e.CT))
}

// Seal encrypts and signs a message for the recipient whose X25519 key is given.
func Seal(self *Identity, to, toBox string, m *Message, profile *Doc) (*Envelope, error) {
	box, err := hex.DecodeString(toBox)
	if err != nil {
		return nil, errors.New("recipient has no message key")
	}
	key, err := msgKey(self, box, self.Pub(), to)
	if err != nil {
		return nil, err
	}
	plain, _ := json.Marshal(m)
	blk, _ := aes.NewCipher(key)
	gcm, _ := cipher.NewGCM(blk)
	nonce := make([]byte, gcm.NonceSize())
	rand.Read(nonce)
	e := &Envelope{V: 1, From: self.Pub(), To: to, Time: time.Now().UnixMilli(), Nonce: base64.StdEncoding.EncodeToString(nonce), Profile: profile}
	aad := []byte(e.From + "/" + e.To)
	e.CT = base64.StdEncoding.EncodeToString(gcm.Seal(nil, nonce, plain, aad))
	e.Sig = hex.EncodeToString(ed25519.Sign(self.Sign, envSigBytes(e)))
	return e, nil
}

// Open checks the sender's signature and decrypts. fromBox is the sender's X25519 key.
func Open(self *Identity, e *Envelope, fromBox string) (*Message, error) {
	if e.V != 1 || e.To != self.Pub() || !hex64.MatchString(e.From) {
		return nil, errors.New("not for this node")
	}
	sig, err := hex.DecodeString(e.Sig)
	pub, _ := hex.DecodeString(e.From)
	if err != nil || len(sig) != ed25519.SignatureSize || !ed25519.Verify(pub, envSigBytes(e), sig) {
		return nil, ErrBadSig
	}
	box, err := hex.DecodeString(fromBox)
	if err != nil {
		return nil, errors.New("unknown sender key")
	}
	key, err := msgKey(self, box, self.Pub(), e.From)
	if err != nil {
		return nil, err
	}
	nonce, err1 := base64.StdEncoding.DecodeString(e.Nonce)
	ct, err2 := base64.StdEncoding.DecodeString(e.CT)
	if err1 != nil || err2 != nil {
		return nil, errors.New("bad envelope")
	}
	blk, _ := aes.NewCipher(key)
	gcm, _ := cipher.NewGCM(blk)
	if len(nonce) != gcm.NonceSize() {
		return nil, errors.New("bad envelope")
	}
	plain, err := gcm.Open(nil, nonce, ct, []byte(e.From+"/"+e.To))
	if err != nil {
		return nil, errors.New("could not decrypt message")
	}
	var m Message
	if err := json.Unmarshal(plain, &m); err != nil {
		return nil, err
	}
	if m.From != e.From {
		return nil, errors.New("message sender does not match envelope")
	}
	return &m, nil
}

// applyMessage adds a message to its thread if the sender is allowed to send it now.
// The same rules run on both sides, so neither party can push the other's state.
func applyMessage(t *Thread, m *Message) error {
	for _, x := range t.Messages {
		if x.ID == m.ID {
			return errDuplicate
		}
	}
	if m.Seller != t.Seller || m.Buyer != t.Buyer || m.Listing != t.Listing {
		return errors.New("message is for another conversation")
	}
	fromSeller, fromBuyer := m.From == t.Seller, m.From == t.Buyer
	if !fromSeller && !fromBuyer {
		return errors.New("sender is not part of this conversation")
	}
	if !textOK(m.Text, 4000, false) {
		return errors.New("message too long")
	}
	switch m.Type {
	case MsgText, MsgMeetup:
		if !textOK(m.Text, 4000, true) {
			return errors.New("empty message")
		}
	case MsgReserveRequest:
		if !fromBuyer {
			return errors.New("only the buyer asks to reserve")
		}
		if t.Reservation == "reserved" || t.Reservation == "sold" {
			return errors.New("already reserved")
		}
		t.Reservation = "requested"
	case MsgReserve:
		if !fromSeller {
			return errors.New("only the seller reserves")
		}
		if t.Reservation == "reserved" || t.Reservation == "sold" {
			return errors.New("already reserved")
		}
		t.Reservation = "reserved"
	case MsgCancel:
		if t.Reservation != "reserved" && t.Reservation != "requested" {
			return errors.New("nothing to cancel")
		}
		t.Reservation = "canceled"
		for _, p := range t.Payments {
			if p.open() {
				p.State, p.Updated = PayCanceled, m.Time
			}
		}
	case MsgSold:
		if !fromSeller {
			return errors.New("only the seller marks sold")
		}
		if t.Reservation != "reserved" {
			return errors.New("reserve the item for this buyer first")
		}
		t.Reservation = "sold"
	case MsgPayRequest:
		if !fromSeller || m.Pay == nil {
			return errors.New("only the seller requests payment")
		}
		if t.Reservation != "reserved" {
			return errors.New("reserve the item for this buyer first")
		}
		p := *m.Pay
		if Currencies[p.Currency] == nil || ValidateAddress(p.Currency, p.Network, p.Address) != nil || p.State != PayRequested || !hex16(p.ID) {
			return errors.New("bad payment request")
		}
		if _, dup := t.Payments[p.ID]; dup {
			return errDuplicate
		}
		p.StartHeight, p.Exclude, p.LastCheck, p.CheckErr = 0, nil, 0, ""
		t.Payments[p.ID] = &p
	case MsgPaySent:
		p := t.Payments[m.PayID]
		if !fromBuyer || p == nil {
			return errors.New("only the buyer reports sending a payment")
		}
		if p.State != PayRequested {
			return errors.New("payment is not waiting")
		}
		if !textOK(m.TxID, 200, false) {
			return errors.New("transaction id too long")
		}
		p.State, p.TxID, p.Updated = PayReported, m.TxID, m.Time
	case MsgPayUpdate:
		p := t.Payments[m.PayID]
		if !fromSeller || p == nil {
			return errors.New("only the seller updates a payment")
		}
		if m.State != PaySeen && m.State != PayConfirmed && m.State != PayReceived {
			return errors.New("bad payment state")
		}
		if !p.open() && !(p.State == PaySeen) {
			return errors.New("payment is closed")
		}
		p.State, p.Confs, p.Updated = m.State, m.Confs, m.Time
		if m.TxID != "" {
			p.TxID = m.TxID
		}
	case MsgPayCancel:
		p := t.Payments[m.PayID]
		if p == nil || !p.open() {
			return errors.New("payment is not open")
		}
		p.State, p.Updated = PayCanceled, m.Time
	default:
		return errors.New("unknown message type")
	}
	t.Messages = append(t.Messages, m)
	t.Updated = m.Time
	if m.Title != "" && t.Title == "" {
		t.Title = m.Title
	}
	return nil
}

var errDuplicate = errors.New("duplicate message")

func hex16(s string) bool { return len(s) == 16 && idRe.MatchString(s) }

func randomID(n int) string {
	b := make([]byte, n)
	rand.Read(b)
	return hex.EncodeToString(b)
}
