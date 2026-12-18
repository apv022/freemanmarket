package market

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/binary"
	"errors"
	"fmt"
	"math/big"
	"net/url"
	"strings"
	"time"
)

// Freeman Market never holds a wallet or a key. A seller opts into currencies and gives a
// receiving address; a payment request is a labelled amount and address the buyer pays from
// their own wallet. Nothing is marked paid because a link was clicked: only the seller's own
// wallet (through an optional read-only check) or the seller's own confirmation does that.

type CurrencyInfo struct {
	Code         string   `json:"code"`
	Name         string   `json:"name"`
	Ticker       string   `json:"ticker"`
	Decimals     int      `json:"decimals"`
	Scheme       string   `json:"scheme"`
	AmountParam  string   `json:"-"`
	TagDecimals  int      `json:"-"` // the unique tag lives in these last decimals
	Networks     []string `json:"networks"`
	Experimental bool     `json:"experimental"`
	Note         string   `json:"note,omitempty"`
}

// This build only allows test networks: mainnet is not in any list.
var Currencies = map[string]*CurrencyInfo{
	"xmr": {Code: "xmr", Name: "Monero", Ticker: "XMR", Decimals: 12, Scheme: "monero", AmountParam: "tx_amount", TagDecimals: 8,
		Networks: []string{"regtest", "stagenet", "testnet"},
		Note:     "Monero regtest uses mainnet-format addresses: only pay from a regtest wallet."},
	"btc": {Code: "btc", Name: "Bitcoin", Ticker: "BTC", Decimals: 8, Scheme: "bitcoin", AmountParam: "amount", TagDecimals: 8,
		Networks: []string{"regtest", "signet", "testnet"}},
	"rayn": {Code: "rayn", Name: "Raynits", Ticker: "RAYN", Decimals: 8, Scheme: "raynits", AmountParam: "amount", TagDecimals: 8,
		Networks: []string{"regtest"}, Experimental: true,
		Note: "Experimental. Local test networks only: Raynits has no public network or real-use wallet yet."},
}

var CurrencyOrder = []string{"xmr", "btc", "rayn"}

// PayConfig is a seller's setup for one currency.
type PayConfig struct {
	Enabled  bool     `json:"enabled"`
	Network  string   `json:"network"`
	Address  string   `json:"address"`
	MinConf  int      `json:"min_conf"`
	Verifier Verifier `json:"verifier"`
}

// Verifier describes an optional read-only check against the seller's own wallet or node.
type Verifier struct {
	Kind       string `json:"kind"` // none, bitcoind, monero-wallet-rpc, raynits-wallet
	URL        string `json:"url,omitempty"`
	User       string `json:"user,omitempty"`
	Password   string `json:"password,omitempty"`
	CookieFile string `json:"cookie_file,omitempty"`
	WalletBin  string `json:"wallet_bin,omitempty"`
	WalletFile string `json:"wallet_file,omitempty"`
	NodeDir    string `json:"node_dir,omitempty"`
}

// Payment request states. Only the seller's side moves a request to seen, confirmed or
// received; the buyer can only report that they sent it.
const (
	PayRequested = "requested"
	PayReported  = "buyer_reported" // buyer says they sent it; not verified
	PaySeen      = "seen"           // seller's wallet sees it, not yet confirmed enough
	PayConfirmed = "confirmed"      // seller's wallet sees enough confirmations
	PayReceived  = "received"       // seller confirmed receipt by hand
	PayCanceled  = "canceled"
	PayExpired   = "expired"
)

// Payment is a request for one item in one currency.
type Payment struct {
	ID          string   `json:"id"`
	Currency    string   `json:"currency"`
	Network     string   `json:"network"`
	Address     string   `json:"address"`
	Amount      uint64   `json:"amount"` // base units, unique tag included
	Label       string   `json:"label"`
	Created     int64    `json:"created"`
	Expires     int64    `json:"expires"`
	State       string   `json:"state"`
	TxID        string   `json:"txid,omitempty"`
	Confs       int      `json:"confs,omitempty"`
	Note        string   `json:"note,omitempty"`
	Updated     int64    `json:"updated"`
	StartHeight uint64   `json:"start_height,omitempty"` // seller-side only
	Exclude     []string `json:"exclude,omitempty"`      // seller-side only: matches that predate the request
	LastCheck   int64    `json:"last_check,omitempty"`
	CheckErr    string   `json:"check_err,omitempty"`
}

func (p *Payment) open() bool {
	return p.State == PayRequested || p.State == PayReported || p.State == PaySeen
}

func pow10(n int) uint64 {
	v := uint64(1)
	for i := 0; i < n; i++ {
		v *= 10
	}
	return v
}

// ParseAmount turns "1.25" into base units for a currency.
func ParseAmount(s string, decimals int) (uint64, error) {
	s = strings.TrimSpace(s)
	if s == "" || strings.HasPrefix(s, "-") || strings.HasPrefix(s, "+") {
		return 0, errors.New("bad amount")
	}
	ip, fp, _ := strings.Cut(s, ".")
	if len(fp) > decimals || ip == "" && fp == "" {
		return 0, fmt.Errorf("at most %d decimals", decimals)
	}
	for _, c := range ip + fp {
		if c < '0' || c > '9' {
			return 0, errors.New("bad amount")
		}
	}
	fp += strings.Repeat("0", decimals-len(fp))
	n, ok := new(big.Int).SetString(strings.TrimLeft(ip+fp, "0")+"0", 10)
	if !ok {
		return 0, errors.New("bad amount")
	}
	n.Div(n, big.NewInt(10))
	if !n.IsUint64() {
		return 0, errors.New("amount too large")
	}
	return n.Uint64(), nil
}

// FormatAmount turns base units into a decimal string without trailing zeros.
func FormatAmount(v uint64, decimals int) string {
	p := pow10(decimals)
	ip, fp := v/p, v%p
	if fp == 0 {
		return fmt.Sprint(ip)
	}
	f := fmt.Sprintf("%0*d", decimals, fp)
	return fmt.Sprintf("%d.%s", ip, strings.TrimRight(f, "0"))
}

// uniqueTag returns a small amount added to a request so the seller's wallet can tell
// payments apart without a new address per request.
func uniqueTag(c *CurrencyInfo) uint64 {
	unit := pow10(c.Decimals - c.TagDecimals)
	var b [8]byte
	rand.Read(b[:])
	return (binary.BigEndian.Uint64(b[:])%9999 + 1) * unit
}

// URI is the wallet link for a request. Opening it changes nothing here.
func (p *Payment) URI() string {
	c := Currencies[p.Currency]
	q := url.Values{}
	q.Set(c.AmountParam, FormatAmount(p.Amount, c.Decimals))
	if p.Currency == "xmr" {
		q.Set("tx_description", p.Label)
	} else {
		q.Set("label", p.Label)
	}
	return c.Scheme + ":" + p.Address + "?" + strings.ReplaceAll(q.Encode(), "+", "%20")
}

// ValidateAddress checks that an address fits the currency and test network. Mainnet
// addresses are refused in this build.
func ValidateAddress(cur, network, addr string) error {
	c, ok := Currencies[cur]
	if !ok {
		return errors.New("unknown currency")
	}
	if !contains(c.Networks, network) {
		return fmt.Errorf("%s network %q is not allowed in this build (test networks only)", c.Name, network)
	}
	switch cur {
	case "btc":
		return validateBTC(network, addr)
	case "xmr":
		return validateXMR(network, addr)
	case "rayn":
		if !strings.HasPrefix(addr, "ray1") || len(addr) < 20 || len(addr) > 4000 || strings.ContainsAny(addr, " \t\n?&=:/") {
			return errors.New("a Raynits address starts with ray1")
		}
		return nil
	}
	return errors.New("unknown currency")
}

func validateBTC(network, addr string) error {
	low := strings.ToLower(addr)
	hrp := "tb"
	if network == "regtest" {
		hrp = "bcrt"
	}
	if strings.HasPrefix(low, hrp+"1") {
		if err := bech32Verify(low, hrp); err != nil {
			return err
		}
		return nil
	}
	if strings.HasPrefix(low, "bc1") || strings.HasPrefix(addr, "1") || strings.HasPrefix(addr, "3") {
		return errors.New("that is a Bitcoin mainnet address; this build takes test-network addresses only")
	}
	ver, err := base58Check(addr)
	if err != nil {
		return err
	}
	if ver != 0x6f && ver != 0xc4 {
		return errors.New("not a Bitcoin test-network address")
	}
	return nil
}

const base58Alphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"

func base58Check(s string) (byte, error) {
	n := new(big.Int)
	for _, c := range s {
		i := strings.IndexRune(base58Alphabet, c)
		if i < 0 {
			return 0, errors.New("bad address characters")
		}
		n.Mul(n, big.NewInt(58)).Add(n, big.NewInt(int64(i)))
	}
	b := n.Bytes()
	for _, c := range s {
		if c != '1' {
			break
		}
		b = append([]byte{0}, b...)
	}
	if len(b) != 25 {
		return 0, errors.New("bad address length")
	}
	h1 := sha256.Sum256(b[:21])
	h2 := sha256.Sum256(h1[:])
	if string(h2[:4]) != string(b[21:]) {
		return 0, errors.New("address checksum does not match (typo?)")
	}
	return b[0], nil
}

func bech32Verify(s, hrp string) error {
	const charset = "qpzry9x8gf2tvdw0s3jn54khce6mua7l"
	pos := strings.LastIndexByte(s, '1')
	if pos != len(hrp) || len(s)-pos-1 < 6 || len(s) > 90 {
		return errors.New("bad address")
	}
	var data []int
	for _, c := range s[pos+1:] {
		i := strings.IndexRune(charset, c)
		if i < 0 {
			return errors.New("bad address characters")
		}
		data = append(data, i)
	}
	gen := []int{0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3}
	chk := 1
	var vals []int
	for _, c := range hrp {
		vals = append(vals, int(c)>>5)
	}
	vals = append(vals, 0)
	for _, c := range hrp {
		vals = append(vals, int(c)&31)
	}
	vals = append(vals, data...)
	for _, v := range vals {
		b := chk >> 25
		chk = (chk&0x1ffffff)<<5 ^ v
		for i := 0; i < 5; i++ {
			if (b>>i)&1 == 1 {
				chk ^= gen[i]
			}
		}
	}
	if chk != 1 && chk != 0x2bc830a3 {
		return errors.New("address checksum does not match (typo?)")
	}
	return nil
}

func validateXMR(network, addr string) error {
	if len(addr) != 95 && len(addr) != 106 {
		return errors.New("a Monero address is 95 characters (106 if integrated)")
	}
	for _, c := range addr {
		if !strings.ContainsRune(base58Alphabet, c) {
			return errors.New("bad address characters")
		}
	}
	first := addr[0]
	ok := false
	switch network {
	case "stagenet":
		ok = first == '5' || first == '7'
	case "testnet":
		ok = first == '9' || first == 'A' || first == 'B'
	case "regtest":
		ok = first == '4' || first == '8'
	}
	if !ok {
		return fmt.Errorf("that does not look like a Monero %s address", network)
	}
	return nil
}

// NewPayment builds a request with a unique tag on the amount.
func NewPayment(cur string, cfg *PayConfig, base uint64, label string, ttl time.Duration) (*Payment, error) {
	c := Currencies[cur]
	if c == nil || cfg == nil || !cfg.Enabled {
		return nil, errors.New("currency is not enabled in your payment settings")
	}
	if err := ValidateAddress(cur, cfg.Network, cfg.Address); err != nil {
		return nil, err
	}
	if base == 0 {
		return nil, errors.New("amount must be more than zero")
	}
	now := time.Now().UnixMilli()
	amt := base + uniqueTag(c)
	if amt < base {
		return nil, errors.New("amount too large")
	}
	return &Payment{ID: randomID(8), Currency: cur, Network: cfg.Network, Address: cfg.Address, Amount: amt,
		Label: label, Created: now, Expires: now + ttl.Milliseconds(), State: PayRequested, Updated: now}, nil
}
