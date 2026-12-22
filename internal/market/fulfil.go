package market

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"errors"
	"net/http"
	"os"
	"path/filepath"
)

func (o *Order) active() bool {
	return o.State == "accepted" || o.State == "disputed" || o.State == "seller reports handoff"
}
func (s *State) held(id string) bool {
	for _, o := range s.Orders {
		if o.Item == id && o.active() {
			return true
		}
	}
	return false
}
func (n *Node) publishStock(s *State, l OwnListing) error {
	l.Rev++
	d, err := SignDoc(n.id, KindListing, l.ID, l.Rev, l.Body)
	if err != nil {
		return err
	}
	if _, err = s.applyDoc(d, "", n.Pub()); err != nil {
		return err
	}
	s.Own[l.ID] = &l
	return nil
}

// The host must be able to print a label. A separate local key protects
// the state file alone, not an attacker controlling the seller host.
func (n *Node) addressCipher(create bool) (cipher.AEAD, error) {
	path := filepath.Join(n.cfg.DataDir, "delivery.key")
	key, err := os.ReadFile(path)
	if create && errors.Is(err, os.ErrNotExist) {
		key = make([]byte, 32)
		rand.Read(key)
		err = writeFileAtomic(path, key, 0600)
	}
	if err != nil {
		return nil, err
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	return cipher.NewGCMWithRandomNonce(block)
}
func (n *Node) sealAddress(id, text string) ([]byte, error) {
	a, err := n.addressCipher(true)
	if err != nil {
		return nil, errors.New("cannot secure delivery details on this host")
	}
	return a.Seal(nil, nil, []byte(text), []byte(id)), nil
}
func (n *Node) readAddress(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	n.store.View(func(s *State) {
		o := s.Orders[r.PathValue("id")]
		if o != nil && o.active() && len(o.Delivery) > 0 {
			if a, err := n.addressCipher(false); err == nil {
				if b, err := a.Open(nil, nil, o.Delivery, []byte(o.ID)); err == nil {
					writeJSON(w, 200, string(b))
					return
				}
			}
		}
		writeErr(w, 404, errors.New("delivery details unavailable"))
	})
}
