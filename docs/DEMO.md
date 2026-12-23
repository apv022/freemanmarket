# January 3 Demo Playbook — Selling One Pen for 500 Sats

> **Goal:** One unforgettable, zero-middleman, zero-install sale on a stranger's iPhone over venue Wi-Fi — then hand them the pen and let them list their own item in a minute.

---

## 1. Setup Before Leaving Home (5 Minutes)

1. **Host or open the static PWA** (`app/dist/` — built via `cd app && npm ci && npm run build`) over HTTPS on your phone.
2. **Install on your phone (optional for seller, never required for buyers):**
   - **iPhone (Safari):** Open the HTTPS URL in Safari → tap **Share** → **Add to Home Screen** → keep **Open as Web App** on → **Add**. (*iOS quirk:* Safari tabs and Home Screen web apps have separate storage; create or restore your key inside the Home Screen app if you launch from there.)
   - **Android (Chrome / Brave / Edge):** Open the HTTPS URL → tap the **Install app** button in the menu bar (or Chrome's **⋮ → Add to Home screen / Install app**). Android installs a full standalone WebAPK with vibration, Screen Wake Lock while holding up the QR, and native wallet app choosers.
3. **Create a dedicated shop identity (or connect your Nostr signer):**
   - Open **Account** → pick a display name (e.g. `APV's Table`) → tap **Create seller account**, OR tap **Connect mobile signer** to pair with **Amber** on Android (`nostrconnect://`) or a NIP-46 signer on iPhone.
   - Immediately back up any local key under **Encrypted key backup (NIP-49)** (`ncryptsec1...`) and save it in your password manager. *No one can reset this key for you.*
4. **Connect a receive-only Lightning wallet:**
   - Open **Wallets** → paste a **receive-only** NWC URI (`nostr+walletconnect://...` granting ONLY `make_invoice`, `lookup_invoice`, `get_info`, `notifications` — e.g. from Alby Hub). Freeman will **refuse** any NWC URI that includes `pay_invoice` or other spending permissions.
   - Optional backup: also add a Lightning Address (`user@domain`) that supports LUD-21 `verify`, plus a watch-only Bitcoin `zpub`/`wpkh(...)` (verify Address #0 matches your wallet) and fresh Monero subaddresses.
5. **Create the Pen listing:**
   - Open **Sell in person** → tap **Create a 500-sat pen listing** (or open **Sell** to take a fresh photo of the actual pen — GPS/EXIF metadata is stripped on your phone before upload).
6. **Run the Pre-flight Readiness Check at the venue:**
   - On **Sell in person**, tap **Check everything now**.
   - Confirm **READY** (at least 1 relay connected, receive-only wallet verified, clock sane). Note: sats-priced items like the 500-sat pen do *not* need fiat FX oracles!
   - Toggle **Play chime on Paid** ON (tap anywhere once on the page first so iOS unlocks Web Audio).

---

## 2. The 60-Second Demo Script

| Time | What You Say & Do | What Happens on Screen |
|---|---|---|
| **0:00** | Hold up the pen and your phone on **Sell in person**. *"I'm selling you this pen for 500 sats. Point your iPhone camera here."* | Big crisp QR (`https://...#item/naddr1...`) and **Black Gel Pen · 500 sats**. |
| **0:10** | Buyer points iPhone camera → taps the Safari banner. *"Nothing to install, no account, no email."* | Safari opens the pen photo, **500 sats**, your name, and one big **Pay** button. |
| **0:20** | *"Tap Pay."* | Buyer's phone silently uses a one-time key, sends a NIP-17 encrypted order, receives your fresh 500-sat BOLT11 invoice, and shows **Open wallet (500 sats)**. |
| **0:30** | Buyer taps **Open wallet**, confirms in their Lightning wallet, and switches back to Safari. | Your wallet receives 500 sats and sends an NWC `payment_received` confirmation. |
| **0:40** | Hold up your phone. *"Boom — Paid."* | **Both** phones turn full-screen green **PAID ✓** (with optional chime). Hand over the pen! |
| **0:50** | Point at their screen: *"Now tap 'Sell something yourself' — you can put your own thing on Nostr in a minute."* | Buyer taps **Sell something yourself**, picks a name, takes a photo, sets a price, and goes live. |

---

## 3. Pocket Checklist (Print or Save to Notes)

- [ ] Phone charged (>50%) + cellular hotspot fallback ready if venue Wi-Fi drops.
- [ ] Pen in pocket (bring 2–3 pens so you can tap **Next customer**!).
- [ ] **Sell in person** open with **Check everything now → READY**.
- [ ] Receive-only NWC verified (never spend-capable).
- [ ] One dry run done on **Plan C Rehearsal** beforehand, then **Exit Rehearsal** before the real sale!
- [ ] Volume up slightly if you want the Paid chime (visual green **PAID** screen works across a loud room even on mute).

---

## 4. Failure Playbook (What to Do When Venue Wi-Fi Misbehaves)

| Failure | Immediate Fix (Zero Panic) |
|---|---|
| **One relay dies or stalls** | Freeman connects to multiple relays simultaneously and automatically fails over to any healthy relay. If venue Wi-Fi blocks WebSockets, switch your phone to cellular data. |
| **Buyer's `Open wallet` button doesn't open their wallet on iOS** | Right under the button, buyer taps **Copy invoice** and pastes into their wallet app — or taps **Show QR for another phone**. |
| **Buyer's iPhone suspends Safari while paying** | When buyer switches back to Safari, Freeman's `visibilitychange` / `pageshow` hook reconnects relays and rechecks status automatically. If needed, tap **Recheck status**. Your seller screen **never** depends on the buyer's browser staying alive. |
| **Venue Wi-Fi or Safari is completely wedged (Plan B)** | Tap **Plan B: Scan with Lightning wallet** right under your QR. It switches to a plain `lightning:` BOLT11 invoice QR for the exact 500 sats that any Lightning wallet scans directly. |
| **Your Lightning wallet or internet is totally down (Plan C)** | Tap **Start Plan C Rehearsal (fake wallet)** to walk someone through the flow. The screen shows a permanent striped **`REHEARSAL MODE — FAKE WALLET — NO REAL MONEY`** banner so it can never be mistaken for a real payment. |
| **Buyer paid, your wallet shows it, but NWC notification is delayed** | Check your own wallet app directly. Once you actually see the settled 500 sats, tap **I see it in my wallet (mark Paid manually)** (clearly labelled as manual). Never mark Paid from a buyer's screenshot alone! |
| **Invoice expired before buyer finished** | Buyer taps **Get fresh invoice** — never pay an expired invoice. |
| **What works with one phone offline?** | **Nothing fakes a Paid state.** If the seller phone is offline, the buyer's cached page shows offline status and cannot confirm payment until signal returns; if only the buyer phone drops signal after paying, the seller's phone STILL turns **PAID** independently via the seller's wallet! |

---

## 5. Short, Honest Answers to Common Party Questions

- **Who holds the money?**  
  *Nobody in the middle.* Money moves straight from the buyer's Lightning, Bitcoin, or Monero wallet to the seller's own wallet. Freeman Market never touches custody, never asks for a seed, and refuses any NWC wallet link that has spending permission.
- **What if they don't ship?**  
  *Payments are final — there is no escrow and no refund button in this version.* For strangers, meet in person and inspect before paying, or only send what you can afford to lose. We show factual trust signals (key age, mutual follows, signed buyer notes) instead of fakeable star ratings.
- **Who runs the server?**  
  *There is no required Freeman server.* The web app is plain static HTML/CSS/JS that anyone can copy and self-host, with a published reproducible SHA-256 build hash. Listings and encrypted orders travel over ordinary public (or self-hosted) Nostr relays that you can swap anytime. (Honest caveat: whoever hosts a copy of the website could change the JS they serve, which is why you can verify the hash, self-host, and why Freeman never holds spending keys.)
- **Why not just Shopstr?**  
  Shopstr is great for global Nostr e-commerce (and our NIP-99 listings interoperate with Shopstr!). Freeman Market is built for zero-server static self-hosting, an instant 10-second walk-up iPhone QR sale, first-class Lightning + Bitcoin on-chain + Monero without Cashu mint custody, strict receive-only wallet refusal, and relay-independent signed listing links so no single relay can silence a seller.
- **Is this legal?**  
  *Using Nostr does not remove anyone's legal responsibilities.* Sellers and buyers are responsible for lawful goods, local consumer rules, and taxes in their jurisdiction. Freeman prohibits unlawful goods (weapons, drugs, exploitation, stolen/counterfeit items, fraud) and charges no fee and takes no custody.

---

## 6. Physical iPhone & Android Verification Checklist for APV (Not Verified in Linux VM)

Emulated Playwright WebKit and Android-profile Chromium on Linux verify DOM rendering, WebSockets, IndexedDB, CSP, and layout — **they are NOT physical phones**. Before January 3, run this 10-minute check on real **iPhone and Android** phones with at least **3 real wallets**:

1. **Wallet app handoff (`lightning:`, `bitcoin:`, `monero:`) on real iOS Safari & Android Chrome:**
   - Test tapping **Open wallet** with **Phoenix**, **Zeus**, and **Wallet of Satoshi** (or **CoinOS** / **Blink**) — verify iOS handoff and Android's app chooser both prefill 500 sats cleanly, and test **Copy invoice** fallback.
2. **Real background suspension & return trip:**
   - Open buyer page → tap **Open wallet** → wait 15 seconds in wallet → pay 500 sats → switch back to browser → verify `visibilitychange`/`pageshow` immediately reconnects and flips to **PAID** without manual reload.
3. **Real camera QR scan (iPhone & Android):**
   - Point stock iOS Camera and Android Camera / Google Lens at seller's **Sell in person** QR → confirm browser opens cleanly with no zoom/cropping issues.
   - Tap **Plan B** → scan directly with Phoenix / Zeus / Wallet of Satoshi scanner.
4. **PWA install, icon & Screen Wake Lock:**
   - **iPhone:** Share → Add to Home Screen → verify `apple-touch-icon.png` renders cleanly, opens standalone, and back up/restore key if switching from Safari tab to Home Screen app.
   - **Android:** Tap the **Install app** button in the menu (Chrome/Brave) → verify adaptive maskable icon, standalone launch, vibration on Paid, and Screen Wake Lock keeping the QR lit on **Sell in person**.
5. **Mobile Nostr signers (Amber on Android & iPhone NIP-46 signers):**
   - Tap **Connect mobile signer** in **Account** → open `nostrconnect://` in **Amber** (Android) → approve → return to Freeman and verify signing works without ever pasting an `nsec`.
6. **Real-phone audio chime, vibration & brightness:**
   - Confirm Web Audio chime (and vibration on Android) fires on Paid, and full-screen green **PAID** is readable from 2 metres away in dim party lighting.
7. **Monero `monero:` URI & Bitcoin BIP-21 on real phones:**
   - Test opening `monero:` in **Cake Wallet**, **Monerujo** (Android), or **Stack Wallet**, and `bitcoin:` in **BlueWallet** or **Sparrow**, confirming amount prefills accurately.
8. **Real NWC / LUD-21 seller wallet test:**
   - Connect a real receive-only NWC string (e.g. Alby Hub) and verify a real 500-sat payment triggers **PAID** on both phones; also test pasting a spend-capable NWC string and confirm Freeman refuses it.

