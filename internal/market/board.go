package market

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"regexp"
	"sort"
	"strings"
)

// Feature is an independently selected board entry. The signature binds
// the offer, not the curator's choice of destination or report counts.
type Feature struct {
	Offer   *Doc
	Link    string
	Reports []string
	Hidden  bool
}

var excluded = regexp.MustCompile(`(?i)\b(cocaine|heroin|fentanyl|methamphetamine|cannabis|opioids?|illegal drugs?|firearms?|guns?|rifles?|pistols?|grenades?|ammunition|weapons?|stolen|counterfeit|fake ids?|fraud|trafficking|exploitation|child abuse|sexual services)\b`)

func lawfulOffer(b ListingBody) bool {
	return !excluded.MatchString(strings.Join([]string{b.Title, b.Description, b.Terms, b.Variant}, " "))
}

func shopOrigin(raw string) bool {
	u, err := url.Parse(raw)
	if err != nil || u.Hostname() == "" || u.User != nil || u.RawQuery != "" || u.Fragment != "" || u.Path != "" && u.Path != "/" {
		return false
	}
	return u.Scheme == "https" || u.Scheme == "http" && (u.Hostname() == "127.0.0.1" || u.Hostname() == "localhost" || strings.HasSuffix(u.Hostname(), ".onion"))
}

func (n *Node) boardAdmin(w http.ResponseWriter, r *http.Request) {
	if r.Method == "GET" {
		n.store.View(func(s *State) {
			var own []*Doc
			for _, d := range s.Docs {
				if d.Doc.Author == n.Pub() && d.Doc.Kind == KindListing && listingStatus(d.Doc) == StatusAvailable {
					own = append(own, d.Doc)
				}
			}
			writeJSON(w, 200, map[string]any{"own": own, "board": s.Board, "url": n.ShopURL})
		})
		return
	}
	var input struct {
		Action, Key, Link string
		Offer             *Doc
	}
	if err := readJSON(r, &input); err != nil {
		writeErr(w, 400, err)
		return
	}
	err := n.store.Do(func(s *State) (bool, error) {
		switch input.Action {
		case "add":
			d := input.Offer
			// Browser JSON.stringify preserves field order but unescapes HTML.
			// Restore the encoding used by SignDoc before checking the signature.
			if d != nil {
				b, err := json.Marshal(d.Body)
				if err != nil {
					return false, err
				}
				d.Body = b
			}
			if d == nil || d.Kind != KindListing || d.Verify() != nil || listingStatus(d) != StatusAvailable || !shopOrigin(input.Link) {
				return false, errors.New("choose a signed available offer and a shop origin without a path")
			}
			if old := s.Board[d.Key()]; old != nil && old.Offer.Rev >= d.Rev {
				return false, ErrStale
			}
			if len(s.Board) >= 500 || s.Blocked[d.Author] != nil {
				return false, errors.New("board full or seller blocked")
			}
			s.Board[d.Key()] = &Feature{Offer: d, Link: strings.TrimSuffix(input.Link, "/")}
		case "hide", "show":
			x := s.Board[input.Key]
			if x == nil {
				return false, errNotFound
			}
			x.Hidden = input.Action == "hide"
			if !x.Hidden {
				x.Reports = nil
			}
		default:
			return false, wrongStep
		}
		return true, nil
	})
	if err != nil {
		writeErr(w, 400, err)
		return
	}
	writeJSON(w, 200, true)
}

func (n *Node) boardPublic(w http.ResponseWriter, r *http.Request) {
	n.store.View(func(s *State) {
		type card struct {
			Key, Author, Link string
			Body              ListingBody
			Time              int64
		}
		cards := []card{}
		for k, x := range s.Board {
			if x.Hidden || s.Blocked[x.Offer.Author] != nil {
				continue
			}
			var b ListingBody
			if json.Unmarshal(x.Offer.Body, &b) != nil || !lawfulOffer(b) {
				continue
			}
			cards = append(cards, card{k, x.Offer.Author, x.Link + "/#item/" + x.Offer.ID, b, x.Offer.Time})
		}
		sort.Slice(cards, func(i, j int) bool { return cards[i].Time > cards[j].Time })
		writeJSON(w, 200, map[string]any{"name": s.profile(n.Pub()).Name, "cards": cards})
	})
}
func (n *Node) report(w http.ResponseWriter, r *http.Request) {
	var in struct{ Key, Reason string }
	if r.Header.Get("Content-Type") != "application/json" || json.NewDecoder(http.MaxBytesReader(w, r.Body, 1024)).Decode(&in) != nil || !contains([]string{"Unsafe", "Misleading", "Prohibited", "Unavailable"}, in.Reason) {
		writeErr(w, 400, wrongStep)
		return
	}
	err := n.store.Do(func(s *State) (bool, error) {
		x := s.Board[in.Key]
		if x == nil || x.Hidden {
			return false, errNotFound
		}
		x.Reports = append(x.Reports, in.Reason)
		x.Hidden = true
		return true, nil
	})
	if err != nil {
		writeErr(w, 404, err)
		return
	}
	writeJSON(w, 200, true)
}
