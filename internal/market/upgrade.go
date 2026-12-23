package market

import "slices"

// Retire unsupported payment methods without changing the meaning of another
// author's signature. Old foreign offers can be fetched again at a newer revision.
func (n *Node) upgrade() error {
	return n.store.Do(func(s *State) (bool, error) {
		changed := false
		for c := range s.Settings.Pay {
			if p := s.Settings.Pay[c]; p != nil && p.Verifier.Kind != "receipts" && p.Verifier.Kind != "none" {
				p.Verifier = Verifier{Kind: "none"}
				changed = true
			}
			if Currencies[c] == nil {
				delete(s.Settings.Pay, c)
				changed = true
			}
		}
		for _, t := range s.Threads {
			for id, p := range t.Payments {
				if p == nil || Currencies[p.Currency] == nil {
					delete(t.Payments, id)
					changed = true
				}
			}
			for _, m := range t.Messages {
				if m.Pay != nil && Currencies[m.Pay.Currency] == nil {
					m.Pay = nil
					m.Text = "Retired payment method"
					m.Type = MsgText
					changed = true
				}
			}
		}
		for _, o := range s.Own {
			before := len(o.Body.Accepts)
			o.Body.Accepts = slices.DeleteFunc(o.Body.Accepts, func(c string) bool { return Currencies[c] == nil })
			if before == len(o.Body.Accepts) {
				continue
			}
			o.Rev++
			d, err := SignDoc(n.id, KindListing, o.ID, o.Rev, publicBody(o.Body))
			if err != nil {
				return false, err
			}
			if _, err = s.applyDoc(d, "", n.Pub()); err != nil {
				return false, err
			}
			changed = true
		}
		for k, x := range s.Docs {
			if x.Doc.Kind == KindListing && x.Doc.Author != n.Pub() && x.Doc.Verify() != nil {
				delete(s.Docs, k)
				changed = true
			}
		}
		return changed, nil
	})
}
