package market

import (
	"crypto/ecdh"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
)

// Identity is this node's keypair: ed25519 signs listings, profiles and messages;
// X25519 encrypts direct messages. It never leaves the data directory.
type Identity struct {
	Sign ed25519.PrivateKey
	Box  *ecdh.PrivateKey
}

type identityFile struct {
	Version int    `json:"version"`
	Ed25519 string `json:"ed25519_seed"`
	X25519  string `json:"x25519"`
}

// LoadOrCreateIdentity reads the identity file at path, creating it (mode 0600) if missing.
func LoadOrCreateIdentity(path string) (*Identity, error) {
	b, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		seed := make([]byte, ed25519.SeedSize)
		if _, err := rand.Read(seed); err != nil {
			return nil, err
		}
		box, err := ecdh.X25519().GenerateKey(rand.Reader)
		if err != nil {
			return nil, err
		}
		f := identityFile{Version: 1, Ed25519: hex.EncodeToString(seed), X25519: hex.EncodeToString(box.Bytes())}
		out, _ := json.MarshalIndent(f, "", "  ")
		if err := writeFileAtomic(path, out, 0o600); err != nil {
			return nil, err
		}
		return &Identity{Sign: ed25519.NewKeyFromSeed(seed), Box: box}, nil
	}
	if err != nil {
		return nil, err
	}
	var f identityFile
	if err := json.Unmarshal(b, &f); err != nil {
		return nil, fmt.Errorf("identity file: %w", err)
	}
	seed, err := hex.DecodeString(f.Ed25519)
	if err != nil || len(seed) != ed25519.SeedSize {
		return nil, errors.New("identity file: bad ed25519 seed")
	}
	xb, err := hex.DecodeString(f.X25519)
	if err != nil {
		return nil, errors.New("identity file: bad x25519 key")
	}
	box, err := ecdh.X25519().NewPrivateKey(xb)
	if err != nil {
		return nil, err
	}
	return &Identity{Sign: ed25519.NewKeyFromSeed(seed), Box: box}, nil
}

// Pub is the hex ed25519 public key, the node's identity everywhere.
func (i *Identity) Pub() string { return hex.EncodeToString(i.Sign.Public().(ed25519.PublicKey)) }

// BoxPub is the hex X25519 public key published in the profile.
func (i *Identity) BoxPub() string { return hex.EncodeToString(i.Box.PublicKey().Bytes()) }

// Short is a human-checkable fingerprint of a public key.
func Short(pub string) string {
	if len(pub) < 12 {
		return pub
	}
	return pub[:6] + "…" + pub[len(pub)-4:]
}
