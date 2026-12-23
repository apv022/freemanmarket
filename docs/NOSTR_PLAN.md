# Freeman Market on Nostr — Architecture & Build Plan

**Date:** 2026-12-23 UTC  
**Branch:** `nostr/pwa` (branched from `master` at `1465153`)  
**Status:** Design & protocol specification governing the `app/` phone web app. Supersedes `docs/DECISIONS.md` items 2 and 3, and narrows `AGENTS.md` on mainnet payments as directed by APV.

> **Changed on 2026-12-23, branch `demo/pen-sale`.** In-person sales no longer go through relays. The seller's code carries the signed invoice (see [PROTOCOL.md](PROTOCOL.md)). Sections 7.4 (which QR to show), 10.1 (the pen sale) and 10.4 (which wallet) below describe the first version. For the current state read [HANDOFF.md](HANDOFF.md).

---

## 1. The Target Moment & Core Constraints

Everything in this plan protects one moment first:

> Seller holds up a phone: "I'm selling you this pen for 500 sats."  
> Buyer points an iPhone camera at the QR code → page opens in Safari (no install, no account) → sees pen, price, seller → taps **Pay** → wallet opens prefilled → confirms → seller's phone lights up **Paid**, buyer's phone shows **Paid** → seller hands over pen.  
> Then the buyer can tap **Sell something yourself** and publish a listing in under a minute.

Non-negotiable decisions (fixed by APV):
1. **Nostr is the network** (ordinary relays; Nostr identity *is* Freeman Market identity).
2. **Installable static PWA** (`app/`); buyers never need to install it.
3. **Client-only execution**: no required Freeman server, account DB, order DB, or central index; anyone can host the static files.
4. **First-class payments**: Bitcoin over Lightning, Bitcoin on-chain, and Monero. No altcoins, stablecoins, or tokens.
5. **Strictly non-custodial**: direct buyer-to-seller payment; never hold funds, seeds, or spending authority.
6. **Sol not required**: keep clean seams, do not extend Sol.
7. **Facebook Marketplace simplicity**: zero mandatory jargon (relays, keys, invoices, channels) to buy or sell.
8. **AGPL-3.0-only** license preserved; no custom cryptography.

---

## 2. Decision on the Existing Go App

**Choice:** Build the Nostr PWA as a self-contained static application under `app/` that requires no Go runtime to build, run, or host. Keep the existing Go codebase (`cmd/`, `internal/`, `web/`, `e2e/`) intact, building, and passing its test suite.

**Why:**
- The Go app embodies tested business rules (stock reservation, pickup inspection, shipping label erasure, mutual dispute resolution, excluded unlawful goods, input bounds) and an isolated `cmd/receipts` watch-only reader for Bitcoin Core and Monero regtest.
- Deleting working code would destroy the optional seller-computer helper seam (explicitly valuable for Monero view-only scanning without shipping a 19 MB WASM wallet to phones, and for future Sol integration).
- Porting the domain rules and tests into `app/src/domain/` keeps `app/` 100% static and browser-native while preserving every tested safety invariant.

---

## 3. Specifications & Sources Relied On (Verified 2026-12-23 UTC)

All specs below were fetched directly from upstream canonical repositories on **2026-12-23 UTC** unless marked **UNVERIFIED**:

| Spec / Source | Reference | Verified Date | Notes |
|---|---|---|---|
| Nostr NIP-01 | `nostr-protocol/nips/01.md` | 2026-12-23 | Events, BIP-340 Schnorr, replaceable/addressable kinds, `REQ`/`EVENT`/`EOSE`/`OK` |
| Nostr NIP-05, 07, 09, 19, 40, 42, 50, 56, 65, 69 | `nostr-protocol/nips/{05,07,09,19,40,42,50,56,65,69}.md` | 2026-12-23 | DNS IDs, `window.nostr`, deletion requests, bech32 TLV (`naddr`/`nprofile`/`nevent`), expiry, relay AUTH, search, reports (`1984`), relay lists (`10002`), P2P orders (`38383`) |
| Nostr NIP-17, 44, 59 | `nostr-protocol/nips/{17,44,59}.md` | 2026-12-23 | Private DMs (`kind:1059` gift wrap -> `kind:13` seal -> unsigned rumor, `kind:10050` DM relays); **MUST verify `seal.pubkey === rumor.pubkey`** |
| Nostr NIP-46 | `nostr-protocol/nips/46.md` | 2026-12-23 | Remote signing (`kind:24133`, NIP-44, `bunker://` and `nostrconnect://`, `get_public_key`, `switch_relays`, `logout`) |
| Nostr NIP-47 + NWC-02 | `nostr-protocol/nips/47.md`, `nostr-wallet-connect/nwc/02.md` | 2026-12-23 | NWC (`13194` info, `23194` req, `23195` res, `23197` NIP-44 notification / `23196` NIP-04 legacy, `get_info.methods` permission audit) |
| Nostr NIP-49 | `nostr-protocol/nips/49.md` | 2026-12-23 | `ncryptsec` v0x02, NFKC password + scrypt + XChaCha20-Poly1305, official test vector |
| Nostr NIP-57 | `nostr-protocol/nips/57.md` | 2026-12-23 | Zaps (`9734`/`9735`); explicitly states *"The zap receipt is not a proof of payment"* |
| Nostr NIP-99 | `nostr-protocol/nips/99.md` | 2026-12-23 | Classified listings (`kind:30402`, drafts `kind:30403`); links to Gamma Markets spec |
| Gamma Markets Spec | `GammaMarkets/market-spec/spec.md` | 2026-12-23 | `30402` product tags, `30405` collections, `30406` shipping, NIP-17 `14`/`16`(types 1–4)/`17` orders, `31555` reviews |
| Blossom BUD-01, 02, 11 | `hzrd149/blossom/buds/{01,02,11}.md` | 2026-12-23 | `PUT /upload`, SHA-256 addressed blobs, `kind:24242` `Authorization: Nostr <base64url>` |
| LNURL LUD-01, 06, 16, 21 | `lnurl/luds/{01,06,16,21}.md` | 2026-12-23 | Bech32 LNURL + `?lightning=` fallback, LNURL-pay, Lightning Address, `verify` endpoint (`settled`, `preimage`) |
| Bitcoin BIP-21, 84, 321, 353 | `bitcoin/bips/bip-{0021,0084,0321,0353}.mediawiki` | 2026-12-23 | `bitcoin:` URI superseded by BIP-321 unified QR (`bitcoin:<addr>?amount=...&lightning=...`), native SegWit `m/84'/0'/0'/0/i`, DNS payment instructions |
| Lightning BOLT-11, BOLT-12 | `lightning/bolts/{11,12}-*.md` | 2026-12-23 | Bech32 invoice decoding (amount, payment_hash, expiry) and Offers |
| Monero URI & Wallets | `docs.cakewallet.com/faq/glossary/uri-scheme`, `docs.getmonero.org` | 2026-12-23 | `monero:<subaddress>?tx_amount=<xmr>&tx_description=<text>`, subaddresses, view-only wallet scanning |
| Shopstr | `shopstr-eng/shopstr` (`GPL-3.0`) | 2026-12-23 | Canonical `30402` parser inspected for interoperability only; **zero code copied** (GPL-3.0 vs AGPL-3.0-only) |
| Plebeian Market | `PlebeianApp/market` (`GPL-3.0`) | 2026-12-23 | Bun/TanStack/NIP-15+NIP-99 community market inspected; **zero code copied** |
| iOS Safari PWA Limits | `openpwa.net/reference/platforms/ios-safari/`, `openpwa.net/reference/storage/safari-seven-day-cap/` | 2026-12-23 | Home Screen storage isolation, 7-day ITP eviction in tabs, PNG `apple-touch-icon`, Web Push gated to installed mode |
| Physical iPhone Safari + real wallets | **UNVERIFIED (hardware unavailable in VM)** | — | Custom URI scheme (`lightning:`, `bitcoin:`, `monero:`) OS handoff, Safari tab suspension/resume with real wallet apps, iOS vibration/audio policy, real-phone Monero WASM battery/RAM. Listed explicitly in `docs/DEMO.md` for APV to verify on hardware. |

---

## 4. Throwaway Risk Probes (Observed 2026-12-23 UTC)

Before writing product code, we ran `scratch/probes/run-probes.mjs` against both **Playwright Chromium** and **Playwright WebKit** at iPhone viewport (`390x844`):
1. **Fresh browser -> local relays**: Both Chromium and WebKit opened parallel WebSockets to two local relays, survived relay #1 abruptly closing mid-session (`relayClosed: true`), and deduplicated duplicate `EVENT` frames from relay #2 before `EOSE`.
2. **Phone payment detection (LUD-16 -> LUD-06 -> LUD-21)**: Both Chromium and WebKit fetched CORS-enabled LNURL metadata, requested an invoice, polled `verify` across `settled: false -> true`, and cryptographically checked `SHA-256(preimage) === payment_hash` via Web Crypto (`isSecureContext: true`).
3. **Visibility return hook**: Both engines delivered `visibilitychange` cleanly without state loss, validating the resume-recheck pattern when returning from an external wallet app.
- **Unverified by probe**: Real iOS Safari's OS-level app switch on `lightning:` tap and background TCP socket termination must still be verified on physical iPhones.

---

## 5. Comparison: Shopstr, Plebeian Market, and Freeman Market

| Dimension | Shopstr (`GPL-3.0`) | Plebeian Market (`GPL-3.0`) | Freeman Market (`AGPL-3.0-only`) |
|---|---|---|---|
| **What they do well** | Broad NIP support (NIP-99, NIP-17, NIP-47, NIP-57, NIP-60/61 Cashu, Blossom, NIP-85 reviews), clean consumer storefront, canonical `30402` parser. | Strong community/stall identity, auctions, circular-economy framing, `nak` local dev workflow. | Static zero-server PWA; instant in-person pen-sale QR mode; first-class Lightning + BTC on-chain + Monero; strict non-spending wallet audit; honest factual trust without star-score theater. |
| **Where newcomers get stuck** | Requires understanding Cashu mints/ecash or NWC setup; heavier Next.js + server API routes (`pages/api/db/*`, HODL/escrow endpoints); not tuned for a 10-second in-person phone-to-phone QR sale. | Requires hosting/seeding an instance (`APP_RELAY_URL`, admin `/setup`, backend/DB), historically NIP-15 heavy, no Monero, no zero-install walk-up buyer flow. | Trade-off: without a central indexer, discovery depends on chosen public relays; without escrow, remote buyers must assess seller trust directly. |
| **Interoperability** | We emit standard NIP-99 `kind:30402` + Gamma tags (`d`, `title`, `summary`, `price`, `image`, `location`, `t`, `status`, `published_at`, `stock`, `type`, `visibility`) and parse Shopstr/Gamma listings cleanly. Verified via automated interop test vectors. | Compatible with NIP-99 listings published to shared relays. | Zero code copied from either GPL-3.0 project. |

---

## 6. iOS Safari PWA Constraints & Mitigations (2026)

1. **Safari tab vs Home Screen storage isolation**: On iOS, Safari tabs and installed Home Screen PWAs have *separate* IndexedDB/localStorage jars. **Mitigation**: Sellers who start in Safari and later install to Home Screen are prompted to transfer via NIP-49 `ncryptsec` backup/restore; buyers never need persistent accounts.
2. **7-day ITP eviction cap (Safari tabs) & disk pressure**: Script-writable storage in Safari tabs is wiped after 7 days of Safari use without interaction on that origin. Home Screen apps have a separate counter and request `navigator.storage.persist()`, which still is not a guarantee under disk pressure. **Mitigation**: Prompt backup immediately after first listing; all public catalog/profile/relay data is reconstructible from Nostr relays; orders are recoverable from NIP-17 self-wraps on DM relays.
3. **Icons**: iOS ignores SVG `apple-touch-icon`. **Mitigation**: Ship generated PNG icons (`180x180` apple-touch-icon, `192x192` and `512x512` manifest icons) alongside the single swappable `app/assets/logo.svg` Hand of the Philosophers asset.
4. **Background suspension**: Switching to a Lightning/Bitcoin/Monero wallet suspends the Safari/PWA process and drops WebSockets. **Mitigation**: Persist active order/invoice state in IndexedDB before opening any `lightning:`/`bitcoin:`/`monero:` link; on `visibilitychange`, `pageshow`, `focus`, and `online`, immediately reconnect relays and re-query invoice status (NWC `lookup_invoice`, LUD-21 `verify`, or Esplora). The seller's phone polls/subscribes independently and never depends on the buyer's browser staying alive.
5. **No `navigator.vibrate` on iOS**: **Mitigation**: Paid state uses an unmistakable full-screen high-contrast celebration + optional Web Audio chime (respecting `prefers-reduced-motion` and mute toggle) + `navigator.vibrate` only when supported.
6. **Clipboard & Share Sheet**: iOS requires `navigator.clipboard.writeText` inside a synchronous user gesture. **Mitigation**: Pre-fetch invoices before tapping **Copy invoice**, fall back to selectable read-only field + `execCommand('copy')`; use `navigator.share` when available.
7. **Camera**: Use `<input type="file" accept="image/*" capture="environment">` for zero-friction photo capture on iOS Safari, plus `getUserMedia` QR scanning when needed.
8. **Notifications**: Web Push requires an installed Home Screen PWA on iOS 16.4+ and a push server (which violates client-only zero-server design). **Mitigation**: In-app live inbox, sound/visual Paid banner, and `setAppBadge` when supported; no push server required.

---

## 7. Architectural Choices (Options, Attacks, Picks)

### 7.1 Identity & Signing
- **Option 1: In-device key encrypted at rest (Web Crypto AES-GCM + PBKDF2/scrypt + NIP-49 export/import) + NIP-07 + NIP-46 (`bunker://`/`nostrconnect://`) + `nsec` last-resort + silent ephemeral per-seller buyer keys.**
  - *Attacks*: XSS or compromised static host could steal an unlocked in-memory key or intercept decrypted IndexedDB keys; `nsec` paste exposes key in clipboard history; NIP-46 bunker relay sees encrypted signing cadence.
- **Option 2: NIP-07 / NIP-46 only (no local key generation).**
  - *Attacks / Failure*: Breaks iPhone Safari newcomers (no NIP-07 extensions on stock iOS Safari; requiring Amber/bunker kills "sell in 1 minute").
- **Option 3: Server-managed custodial auth.**
  - *Attacks*: Violates zero-server, custody-free architecture; honeypot for compromise.
- **Pick:** **Option 1**, ordered simplest-first:
  1. **Browse/Buy**: Silent per-seller ephemeral keypair generated in browser memory/IndexedDB for each distinct seller (never reused across unrelated sellers).
  2. **New Seller**: "Pick a name" → generates `secp256k1` key locally via `@noble/curves`, stores encrypted at rest (Web Crypto AES-GCM; passphrase lock optional on creation, strongly encouraged for NIP-49 `ncryptsec` backup right after first listing). Plain warning: *browser storage does not protect against a malicious website host or compromised device*.
  3. **Existing Nostr user**: Auto-detect NIP-07 (`window.nostr`), offer NIP-46 (`bunker://` paste or `nostrconnect://` QR/deep-link for iPhone signers like Primal/Amber/nsec.app, with return-trip reconnect), `nsec` behind an explicit warning as last resort, and `npub` strictly as **View-only** (never appears signed in).
  4. Support **multiple identities** (e.g., separate shop identity from public Nostr profile) and warn before publishing listings from an existing public identity (links sales and town permanently).

### 7.2 Listing Schema & Interoperability
- **Option 1: NIP-99 (`kind:30402`, drafts `kind:30403`) + Gamma Markets e-commerce tags (`d`, `title`, `summary`, `price`, `image`, `location`, `g`, `t`, `status`, `published_at`, `stock`, `type`, `visibility`, `shipping_option`, `spec`) + optional Freeman extensions (`mode`, `expected`, `terms`, `accepts`, `condition`, `expiration`).**
  - *Attacks*: Malicious listings injecting XSS in markdown/tags, fake high timestamps, replay of sold/deleted listings by lying relays, exact GPS coordinates in `location`/`g`.
- **Option 2: NIP-15 stalls/products (`30017`/`30018`).**
  - *Attacks / Failure*: Explicitly deprecated in `nostr-protocol/nips/15.md` ("Warning unrecommended: too complicated, try NIP-99 instead"); poor interoperability with modern Nostr markets.
- **Pick:** **Option 1**. All strings are plain-text escaped on render (no raw HTML markdown); geohash capped to coarse precision (<= 5 chars, ~5 km) and exact street addresses rejected/warned; NIP-09 `kind:5` deletion requests verified for `deletion.pubkey === listing.pubkey` with honest UI disclosure that relays may retain copies.

### 7.3 Image Hosting & EXIF Sanitization
- **Option 1: On-device Canvas re-encoding (strips all EXIF/GPS/camera metadata, resizes to max 1280px JPEG/WebP) + Blossom (BUD-02/BUD-11 `kind:24242` auth) uploading to >=2 user-configurable Blossom servers with SHA-256 hash recorded in tags, graceful placeholder fallback if remote hosts fail.**
  - *Attacks*: Malicious image host swaps an image for a different item (mitigated by SHA-256 hash in URL/tag and optional verification); image host goes offline (mitigated by multi-host upload & `fallback` URLs); tracking via third-party image fetch (mitigated by `referrerpolicy="no-referrer"` and clear host disclosure).
- **Option 2: Inline Base64 data URIs inside Nostr events.**
  - *Attacks / Failure*: Relays reject events >64 KB; bloats relay bandwidth and causes slow mobile loads.
- **Pick:** **Option 1**, with optional small thumbnail data-URI fallback (<12 KB) only in local/rehearsal mode when no Blossom host is reachable.

### 7.4 Lightning Payments & Proof of Payment (The Pen Demo)
- **Option 1: Receive-only NWC (NIP-47 `make_invoice` + `lookup_invoice` + `get_info` + kind `23197` notifications) AND Lightning Address with LUD-21 `verify`, with clean fallback to manual confirmation (explicitly labeled) and optional off-by-default NIP-57 zap.**
  - *Attacks*:
    - Spend-capable NWC secret compromised by malicious host/XSS → **Mitigation**: On connect, call `get_info` and read `kind:13194`; **REFUSE** any connection whose granted methods include `pay_invoice`, `multi_pay_invoice`, `pay_keysend`, `multi_pay_keysend`, or `make_hold_invoice` spending equivalents. Show step-by-step instructions to create a receive-only connection and abort.
    - Lying buyer claims "I paid" → **Mitigation**: Never turn green on buyer claim or NIP-57 zap receipt alone. **Paid** requires the seller's own NWC `lookup_invoice` (`state === 'settled'` + matching `payment_hash` + `amount >= expected`) OR LUD-21 `verify` (`settled === true` + `SHA-256(preimage) === invoice.payment_hash`) OR seller tapping explicitly labeled *"I see it in my wallet (manual)"*.
    - Invoice swap by attacker/relay → **Mitigation**: Seller signs the invoice inside NIP-17 `kind:16` type-2 payment request (or displays it directly on seller phone); buyer client decodes BOLT11 locally, verifies `amount` matches the quoted sats and `expiry` is in the future before enabling **Pay**.
- **Option 2: NIP-57 Zap Receipts (`kind:9735`) as primary payment proof.**
  - *Attacks*: NIP-57 spec explicitly warns *"The zap receipt is not a proof of payment"*; public `kind:9735` leaks buyer, seller, and exact amount permanently on public relays; many Lightning addresses don't publish `9735` reliably under bad venue Wi-Fi.
- **Pick:** **Option 1** (Receive-only NWC + LUD-16/LUD-21 `verify`; NIP-57 public zap strictly optional & off by default).

**Investigation of LUD-01 (`?lightning=LNURL...`) Single-QR Trade-off:**
- Per LUD-01, appending `?lightning=LNURL1...` to an `https://` listing URL allows wallet QR scanners to extract the `lightning` parameter while iPhone cameras open the `https://` webpage.
- **Critical catch**: A static LNURL-pay URL (`/.well-known/lnurlp/user`) returns `minSendable..maxSendable` and lets the payer enter *any* amount — it does **not** lock the exact pen price (500 sats) or bind an order ID unless the seller runs a custom per-item LNURL server!
- **Decision**: Because a static LNURL cannot guarantee the exact item and amount, **we do NOT append a misleading static `?lightning=LNURL...` to the primary QR**. Instead:
  1. Default QR on `Sell in person` is the clean `https://...#item/<naddr>` camera link (so any iPhone camera opens Safari immediately, sees the pen & exact 500 sats, and taps Pay).
  2. One-tap toggle right beneath the QR switches immediately to **"Scan with wallet"** (Plan B): a plain `lightning:<bolt11>` QR for the exact freshly generated 500-sat invoice!

### 7.5 Bitcoin On-Chain
- **Option 1: On-device BIP-32/84 watch-only derivation (`xpub`/`zpub`/`tpub`/`vpub` or `wpkh(...)` output descriptor) using `@scure/bip32` + `@scure/base` (Bech32) generating one fresh address per order, PLUS single-address manual paste, PLUS selectable Esplora/Mempool REST watcher (or local `cmd/receipts` helper).**
  - *Attacks*: Seller accidentally pastes an `xprv`/`zprv`/`tprv`/WIF/seed phrase → **Mitigation**: Immediately refuse and reject in UI before saving; never log. Esplora server learns which addresses seller watches → **Mitigation**: Disclose clearly, let seller choose among multiple Esplora servers or point to their own local node/Electrs/Mempool instance. 0-conf double-spend (RBF) → **Mitigation**: Show `waiting` → `seen (unconfirmed — replaceable)` → `confirming (x/N)` → `confirmed`; allow accepting unconfirmed only with an explicit RBF warning for low-value in-person trades.
- **Option 2: Static reused Bitcoin address.**
  - *Attacks*: Destroys privacy and makes order attribution ambiguous when two buyers pay similar amounts.
- **Pick:** **Option 1**, with optional BIP-321 unified QR (`bitcoin:<addr>?amount=<btc>&lightning=<bolt11>`) when both Lightning and on-chain are enabled.

### 7.6 Monero
- **Options compared:**
  1. **Browser WASM wallet (`monero-ts`)**: Checked npm registry (`monero-ts@0.11.23`, MIT) — **19.1 MB unpacked** WASM payload, heavy CPU/battery/RAM on iOS Safari to scan blocks from restore height, and still requires trusting a remote `monerod` node with timing/IP unless self-hosted.
  2. **Optional local seller helper (`cmd/receipts` already in this repo)**: Seller's computer runs `monero-wallet-rpc` with view-only wallet; phone/browser queries only the local address-scoped receipt endpoint. Zero WASM download, private view key never enters the browser or relays.
  3. **Buyer transaction proof (`check_tx_proof`) / Tx Key verification + Manual confirmation**: Instant, tiny bundle, works on any phone with zero view-key exposure, clearly labeled as manual until verified against the seller's wallet or local helper.
- **Pick:** **Lazy-loaded Monero module** (`app/src/pay/monero.js`, loaded strictly on demand so initial page load pays 0 bytes for Monero). Supports:
  - Fresh subaddress per order (from seller's pre-generated subaddress pool or local helper; never reuses a subaddress across orders).
  - Standard `monero:<subaddress>?tx_amount=<xmr>&tx_description=<encoded>` URI + QR (tested against Cake Wallet / Stack Wallet URI specs; hardware iPhone test flagged for APV).
  - Verification via (a) optional seller-run local receipt helper (`cmd/receipts` seam, with honest warning), (b) buyer-supplied txid/tx-proof inspection helper, or (c) clearly labeled manual confirmation (`"I see it in my Monero wallet"`).
  - Displays Monero unlock status (`0/10` confirming / locked → `10/10` unlocked & confirmed). Never promises instant finality. Private view key is **never** sent to any relay, third-party server, or Freeman host.

### 7.7 Fiat / Sats Pricing
- **Option 1: Multi-source quote (2+ independent CORS-friendly BTC/fiat APIs, e.g. CoinGecko + Coinbase + Kraken/Mempool) taking the median, halting if sources disagree by >2% or are stale (>5 min), with a visible quote expiry countdown (default 10 min) and integer-only arithmetic (cents & sats/msats).**
  - *Attacks*: Compromised single price API causes seller to underprice by 10x. Multi-source disagreement check stops checkout instead of quoting a bad rate.
- **Option 2: Single exchange rate feed or floating-point conversion.**
  - *Attacks*: Manipulable single point of failure; IEEE-754 rounding bugs on sats/piconero.
- **Pick:** **Option 1**, with strict integer BigInt/safe-integer units everywhere (`msats`, `sats`, `piconero`, fiat minor units/cents). When a listing is priced directly in `sats`, no FX oracle is required!

### 7.8 Orders & Encrypted Chat (NIP-17 + Gamma)
- **Option 1: NIP-17 (`kind:1059` gift wrap -> `kind:13` seal -> unsigned rumor `kind:14`/`16`/`17`) published to recipient's `kind:10050` DM relays (falling back to listing relay hints if `10050` absent) + self-wrap to sender's relays for multi-device recovery.**
  - *Metadata relays still see*: `kind:1059` wrapper events exist, their randomized `created_at` (within 48h window), the recipient `p` tag, payload size bucket, and client IP address unless behind Tor/VPN. Relays do *not* see sender pubkey, real timestamp, order contents, shipping address, or chat text.
- **Option 2: NIP-04 encrypted DMs (`kind:4`).**
  - *Attacks*: Leaks sender & receiver pubkey pair, exact timestamp, and uses deprecated AES-CBC without MAC.
- **Pick:** **Option 1**. Verify `seal.pubkey === rumor.pubkey` on every unwrap (per NIP-17 mandatory security rule). Shipping addresses are sent *only* after seller acceptance, stored encrypted locally, and offer a one-tap **Erase address locally** button after completion/cancellation.

### 7.9 Spam, Abuse & Trust
- **Option 1: Layered local-first defense**:
  - Client-side verification of every event signature; reject malformed/oversize/future-dated events.
  - Per-pubkey and per-relay rate limits and flood caps.
  - Optional NIP-13 Proof-of-Work threshold filter for strangers.
  - Web of Trust (follows & 2nd-degree follows highlighted, while keeping **New sellers** discoverable via explicit "All / New sellers" toggle so newcomers are never shadow-banned).
  - NIP-51 mute/block lists + NIP-56 `kind:1984` reporting + subscribable community moderation lists (`kind:30000`/`30001`).
  - Existing Freeman excluded unlawful-goods filter ported from `internal/market/board.go` (with honest notice that text filtering is incomplete and Nostr does not remove legal responsibility).
  - **Trust shown as facts, never star scores**: key first-seen age, mutual follows, completed-order signed buyer notes (`kind:31555` text + context, never reduced to a star score or an unexplained "verified" badge).
- **Option 2: Central moderation server / global star rating.**
  - *Attacks*: Sybil review farming (seller buys 100 cheap items from self, then scams on laptops); central censorship choke point.
- **Pick:** **Option 1**.

### 7.10 Hosting, Reproducibility & Honesty
- Static files in `app/dist/` with strict CSP (`default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob: https:; connect-src 'self' wss: https: ws://127.0.0.1:* http://127.0.0.1:* ws://localhost:* http://localhost:*; frame-ancestors 'none'; base-uri 'none'; object-src 'none'; form-action 'self'`).
- Zero third-party scripts, fonts, trackers, or CDNs.
- Reproducible build (`app/scripts/build.mjs`) emitting `dist/BUILD_HASH.json` (SHA-256 of every file + combined tree hash) and enforcing a first-load size budget (<= 160 KB gzipped / <= 450 KB uncompressed for core shell + crypto, with Monero lazy-loaded separately).
- **Honest web-app disclosure**: Whoever serves the HTTPS origin can alter the JavaScript on a future visit. Build hashes and self-hosting let anyone verify a mirror or host their own copy, but do not stop a live server operator from serving modified JS to an unchecked browser. That is why Freeman never holds spending keys.

---

## 8. Exact Nostr Event Examples

### 8.1 NIP-99 + Gamma Listing (`kind: 30402`)
```json
{
  "kind": 30402,
  "pubkey": "<64-hex-seller-pubkey>",
  "created_at": 1767465600,
  "tags": [
    ["d", "pen-jan3-01"],
    ["title", "Pilot G2 Pen (Black, 0.7mm)"],
    ["summary", "Smooth gel pen, tested right here at the Bitcoin party."],
    ["price", "500", "SATS"],
    ["status", "active"],
    ["visibility", "on-sale"],
    ["type", "simple", "physical"],
    ["stock", "1"],
    ["published_at", "1767465600"],
    ["location", "Vancouver, BC"],
    ["g", "c2b2n"],
    ["image", "https://blossom.example/a1b2...64hex.jpg", "1080x810", "0"],
    ["t", "office"],
    ["t", "freemanmarket"],
    ["spec", "condition", "new"],
    ["spec", "delivery", "pickup"],
    ["spec", "accepts", "lightning,btc,xmr"]
  ],
  "content": "Pilot G2 0.7mm black gel pen. Inspect in person, scan, pay 500 sats, take the pen."
}
```

### 8.2 NIP-17 Gift-Wrapped Order Creation (`kind: 16`, `type: 1`)
Inside `kind:1059` (gift wrap, random ephemeral pubkey, `created_at` jittered -48h..0, `["p", "<seller-pubkey>"]`) → `kind:13` (seal, signed by buyer pubkey) → unsigned rumor:
```json
{
  "pubkey": "<buyer-ephemeral-or-nostr-pubkey>",
  "created_at": 1767465700,
  "kind": 16,
  "tags": [
    ["p", "<seller-pubkey>"],
    ["subject", "Order ord-9f4a21"],
    ["type", "1"],
    ["order", "ord-9f4a21"],
    ["amount", "500"],
    ["currency", "SATS"],
    ["item", "30402:<seller-pubkey>:pen-jan3-01", "1"],
    ["delivery", "pickup"],
    ["seq", "1"]
  ],
  "content": "Buying in person at the table"
}
```

### 8.3 Payment Request (`kind: 16`, `type: 2`, Seller → Buyer)
```json
{
  "pubkey": "<seller-pubkey>",
  "created_at": 1767465702,
  "kind": 16,
  "tags": [
    ["p", "<buyer-pubkey>"],
    ["subject", "order-payment"],
    ["type", "2"],
    ["order", "ord-9f4a21"],
    ["amount", "500"],
    ["currency", "SATS"],
    ["payment", "lightning", "lnbc5u1..."],
    ["payment", "bitcoin", "bc1q..."],
    ["payment", "monero", "88..."],
    ["expiration", "1767466302"],
    ["seq", "2"]
  ],
  "content": "Pay 500 sats within 10 minutes."
}
```

### 8.4 Order Status Update (`kind: 16`, `type: 3`, Seller → Buyer: Paid)
```json
{
  "pubkey": "<seller-pubkey>",
  "created_at": 1767465718,
  "kind": 16,
  "tags": [
    ["p", "<buyer-pubkey>"],
    ["subject", "order-info"],
    ["type", "3"],
    ["order", "ord-9f4a21"],
    ["status", "confirmed"],
    ["paid_by", "seller_wallet_verified"],
    ["payment_hash", "<64-hex>"],
    ["seq", "3"]
  ],
  "content": "Payment verified by seller wallet. Handing over pen."
}
```

### 8.5 Shipping Update (`kind: 16`, `type: 4`), Chat (`kind: 14`), Payment Receipt (`kind: 17`), Review (`kind: 31555`)
- Shipping: `kind:16`, `type:4`, `status: processing|shipped|delivered|exception`, optional `tracking`, `carrier`.
- Chat: `kind:14`, `["p", "<peer>"]`, `["subject", "<order-id>"]`, plain text `content`.
- Buyer Payment Claim/Receipt: `kind:17`, `["order", "<order-id>"]`, `["payment", "lightning|bitcoin|monero", "<ref>", "<proof-or-txid>"]`, `["amount", "<amt>"]` — treated as a **claim** until seller's wallet verifies.
- Signed Buyer Note (Review): `kind:31555`, `["d", "a:30402:<seller>:<d>"]`, `["order", "<order-id>"]`, `["rating", "1", "thumb"]` (Gamma interop), rendered in Freeman as factual buyer note + context, never an opaque star score.

---

## 9. Order State Machine

Every transition is identified by a deterministic event ID and monotonic sequence/action guard. Receiving the same event twice, late, or out of order converges to the exact same state (idempotent reducer).

| Current State | Action | Allowed Actor | Guard / Precondition | Next State | Stock Effect |
|---|---|---|---|---|---|
| *(none)* | `create_order` (`type:1`) | Buyer | Listing `active`, `qty >= 1`, `qty <= stock` | `requested` | None (in-person instant mode may auto-accept if stock >= qty) |
| `requested` | `accept` (`type:3 pending`) | Seller | Atomic lock: `availableStock >= qty` (prevents 2 buyers taking last item) | `accepted` | `stock -= qty` (listing updated to `reserved` if `stock === 0`) |
| `requested` | `cancel` (`type:3 cancelled`) | Buyer or Seller | — | `cancelled` | None |
| `accepted` | `inspect_ok` | Buyer | Pickup mode, no invoice yet | `accepted` (`inspected=true`) | None |
| `accepted` | `decline_inspection` | Buyer | Pickup mode, no invoice yet | `cancelled` | `stock += qty` |
| `accepted` | `send_address` | Buyer | Shipping mode, no invoice yet | `accepted` (`addressSet=true`) | None (encrypted locally; sent only after accept) |
| `accepted` | `request_payment` (`type:2`) | Seller | Fresh invoice/address; for remote pickup requires `inspected` (in-person instant skips); for shipping requires `addressSet` | `payment_requested` | None |
| `accepted` | `cancel` | Buyer or Seller | No invoice issued yet | `cancelled` | `stock += qty`; erase local address |
| `payment_requested` | `buyer_sent` (`kind:17`) | Buyer | Before invoice expiry | `payment_requested` (`buyerClaimed=true`, **NOT paid**) | None |
| `payment_requested` | `payment_verified` (`type:3 confirmed`) | Seller | **Only** after seller's wallet confirms exact amount & hash (or explicit manual seller override) | `paid` | None |
| `payment_requested` | `invoice_expired` | System / Seller | `now > expires_at` and no payment observed | `accepted` (allows fresh re-quote) | None |
| `paid` | `handoff` (`type:4 shipped/delivered`) | Seller | Shipping requires tracking ref (<=160 chars) | `handed_off` | None |
| `handed_off` | `confirm_received` (`type:3 completed`) | Buyer | — | `completed` | Mark listing `sold` if `stock === 0`; offer erase local address |
| `accepted` / `payment_requested` / `paid` / `handed_off` | `dispute` | Buyer or Seller | — | `disputed` (`beforeState` recorded) | Frozen |
| `disputed` | `report_return` / `ack_return` / `report_refund` / `ack_refund` | Buyer / Seller (role-checked) | Statements only; never moves funds | `disputed` | None |
| `disputed` | `propose_resume` / `propose_cancel` (mutual agreement) | Both Buyer & Seller | Cancel after observed payment requires buyer `ack_refund`; restock after `handed_off` requires seller `ack_return` | `beforeState` or `cancelled` | Restock only if safe |
| `completed` | `review` (`kind:31555`) | Buyer | Once per order | `completed` (`reviewed=true`) | None |

---

## 10. Payment Data Flows & Honest Wallet Guide

### 10.1 Lightning Flow (In-Person Pen Demo)
1. Seller selects **Pen (500 sats)** on **Sell in person** → seller phone displays big `https://...#item/<naddr>` QR (or 1-tap Plan B BOLT11 QR).
2. Buyer scans QR with iPhone camera → Safari opens listing (fetched via `naddr` relay hints + defaults, signature verified).
3. Buyer taps **Pay (500 sats)** → buyer app sends NIP-17 `kind:16` (`type:1` order) to seller (or, if seller configured LUD-16 with LUD-21 `verify`, can request invoice directly and notify seller).
4. Seller phone receives order, locks stock (`1 -> 0`), asks seller's receive-only NWC wallet (`make_invoice`, `amount: 500000` msats) OR LUD-16 callback for a fresh invoice, verifies decoded BOLT11 amount === 500 sats, sends NIP-17 `kind:16` (`type:2`) back to buyer, and starts watching via NWC `kind:23197` notification + `lookup_invoice` poll (or LUD-21 `verify` poll).
5. Buyer receives invoice, decodes BOLT11 locally, verifies `amount === 500 sats` and unexpired, persists invoice to IndexedDB, offers **Open Wallet** (`lightning:<bolt11>`), **Copy invoice**, and **Show QR**.
6. Buyer switches to wallet and pays.
7. Seller's wallet confirms settlement (`state: settled` + `payment_hash` match, or LUD-21 `settled: true` + `SHA-256(preimage) === payment_hash`).
8. Seller phone immediately lights up **PAID** (full-screen + optional chime) and sends NIP-17 `kind:16` (`type:3 confirmed`) to buyer.
9. Buyer returns to Safari (`visibilitychange`/`pageshow`) → reconnects relays immediately → receives `confirmed` (and/or checks LUD-21 verify) → lights up **PAID**. Seller hands over pen, taps **Next customer**.

### 10.2 Bitcoin On-Chain Flow
1. Seller adds watch-only `xpub`/`zpub`/`tpub`/`vpub` or `wpkh(...)` descriptor (private keys rejected) and verifies derived index `0` against their wallet.
2. Per order, seller derives fresh index `i` (`m/84'/...'/0'/0/i`), builds `bitcoin:<addr>?amount=<btc>&label=<order>` (or BIP-321 unified URI with `&lightning=<bolt11>`), sends in `type:2`.
3. Seller watches `<addr>` via chosen Esplora API (`GET /address/<addr>/txs` + `/blocks/tip/height`) or local `cmd/receipts` helper: `waiting` → `seen (0 conf, RBF warning)` → `confirming` → `confirmed`.

### 10.3 Monero Flow
1. Seller supplies fresh subaddresses (pool or local `cmd/receipts` helper; view key never uploaded).
2. Per order, seller assigns unused subaddress, builds `monero:<subaddr>?tx_amount=<xmr>&tx_description=<order>`, sends in `type:2`.
3. Lazy-loaded `monero.js` watches via local helper or guides manual / tx-proof check; shows `0/10` locked → `10/10` unlocked.

### 10.4 Honest Wallet Recommendations (Shown in App & `docs/DEMO.md`)

| Wallet | Custody | Receives on Fresh Install? | NWC Receive-Only / LUD-21 | Notes |
|---|---|---|---|---|
| **Phoenix** (ACINQ) | Self-custodial | Yes (on-the-fly channel opening fee applies on first receive) | BOLT11 / BOLT12; NWC via `phoenixd` | Best self-custodial mobile UX; first small receive (<10k sats) may incur splice/channel fee — test before party! |
| **Zeus** (embedded / own node) | Self-custodial | Needs liquidity or Olympus LSP | Full NWC via Alby Hub / own node | Great with own node or Alby Hub. |
| **Alby Hub** (self-hosted or cloud node) | Self-custodial (when self-hosted/LDK) | Needs inbound channel | **Best-in-class scoped receive-only NWC** (`make_invoice`, `lookup_invoice`, `notifications` only) + Lightning Address with LUD-21 `verify` | Top recommendation for January 3 seller setup. |
| **Breez / Mutiny-style LDK** | Self-custodial | Varies by LSP liquidity | Varies | Check inbound liquidity before venue. |
| **Wallet of Satoshi / Blink / CoinOS** | **Custodial** | Yes, instant on fresh install (0 inbound setup) | CoinOS supports NWC & LUD-21; Blink/WoS LUD-16 | Easiest for a brand-new buyer or emergency demo fallback — **be honest that a third party holds the coins**. |
| **BlueWallet / Sparrow / Electrum** (BTC on-chain) | Self-custodial | Yes | Watch-only `zpub`/`wpkh(...)` export | Zero custody; verify address #0 matches. |
| **Cake Wallet / Stack Wallet / Feather** (Monero) | Self-custodial | Yes | `monero:` URI + subaddresses + view-only export | Never share private view key with any web service. |

---

## 11. Threat Model Summary (Nostr PWA)

| Threat / Observer | Attack Vector | Mitigation in Freeman Market | Residual Risk |
|---|---|---|---|
| **Public Nostr relays** | See all queries (`REQ` filters), client IPs, listing edits, gift-wrap recipient `p` tags & sizes. | Never publish buyer addresses, phone numbers, or order details publicly; NIP-17 wraps hide sender & real time; user chooses relays; UI explains what each relay learns. | Relays see IP (unless Tor/VPN) and traffic patterns; relays can omit or replay old events. |
| **Lying / malicious relay** | Sends forged signatures, replays old `active` listing after `sold`, floods garbage events. | Verify BIP-340 Schnorr signature & event ID on every event; deduplicate across multiple relays; take newest `created_at` per `(kind, pubkey, d)`; honor verified `kind:5` deletions; cap event size & rate. | If *all* relays censor a newer `sold` update, a buyer could see stale availability until seller rejects order. |
| **Malicious static web host** | Operator swaps JS to steal unlocked local key or swap displayed invoice. | Reproducible builds + published SHA-256 hashes + static self-hosting + strict CSP + no third-party scripts + **never hold spending keys**. | Browser trusts HTTPS origin on load; verify host/mirror or self-host for high value. |
| **Spend-capable NWC connection** | Compromised page drains seller's Lightning wallet via `pay_invoice`. | Inspect `kind:13194` and `get_info.methods`; **refuse** any connection permitting spend methods (`pay_invoice`, `pay_keysend`, `multi_pay_*`). | Wallet service could misreport capabilities; seller should still configure receive-only scope in wallet UI. |
| **Invoice / address swap** | Attacker injects different Lightning invoice or BTC/XMR address. | Seller signs `type:2` inside NIP-17 (`seal.pubkey === seller`); buyer decodes BOLT11/BIP-21/Monero URI and checks exact amount, network, and expiry. | Compromised seller Nostr key can sign fraudulent invoices. |
| **Fake "Paid" spoofing** | Buyer sends fake `kind:17` receipt or rogue NIP-57 `kind:9735` zap receipt. | Seller **never** marks Paid on buyer message or unverified zap; requires seller wallet verification (`lookup_invoice` / LUD-21 preimage hash match) or explicit manual tap. | Seller can still be fooled by a compromised own wallet backend. |
| **XSS via untrusted Nostr events** | `<script>`, `javascript:` URLs, SVG payloads in title, bio, chat, image URLs. | DOM `textContent` everywhere; strict URL scheme allowlist (`https:`, `http://127.0.0.1`, `lightning:`, `bitcoin:`, `monero:`); strict CSP blocking inline scripts. | Browser engine bugs. |
| **Key leakage** | Private key in logs, URL fragments, error reports, or unencrypted backup. | Redaction guard on logger; keys never in URLs; Web Crypto encryption at rest + NIP-49 `ncryptsec` backup. | Unlocked session in memory on compromised device. |
| **Public identity doxxing** | Seller links real-life Nostr identity to local town and physical meetings. | Multi-identity switcher + explicit warning before listing with an existing profile + coarse-only location. | Photos (house numbers, backgrounds) or rare items can still identify people. |
| **iOS storage eviction** | Safari wipes local key or open order after 7 days / disk pressure. | Immediate backup prompt after first listing; NIP-17 self-wraps recover orders from relays; Home Screen install guidance. | Unbacked-up local key lost on wipe cannot be recovered. |
| **Unconfirmed BTC / RBF** | Buyer replaces 0-conf tx before confirmation. | Explicit replaceable-tx warning on 0-conf; default requires confirmations for shipped/valuable orders. | 0-conf acceptance in person remains seller's calculated risk. |

---

## 12. Ranked Build List (No Calendar)

1. **Core PWA Shell, Design System & Crypto Foundation (`app/`)**: Reproducible esbuild bundle, strict CSP, pinned/audited `nostr-tools`/`@noble/*`/`@scure/*`/`qrcode-generator`, monochrome `style.css` design system, single swappable `Hand of the Philosophers` logo + PNG iOS icons, single `i18n/en.js` strings file, service worker offline shell, size-budget CI gate.
2. **The Pen Demo End-to-End (Priority #1)**: Signed NIP-99 `kind:30402` listing, short `naddr` link & QR, zero-signin buyer view with ephemeral key, receive-only NWC + LUD-16/LUD-21 `verify` Lightning invoice + payment detection, `lightning:` + Copy + QR, unmistakable **Paid** celebration on both phones.
3. **January 3 In-Person Mode & Unbreakable Resilience**: `Sell in person` screen (`Next customer`), Pre-flight Readiness Check (relays, NWC non-spend audit, FX oracles, clock), bad Wi-Fi relay failover, iOS suspend/reload resume (`visibilitychange`/`pageshow`/`online`), invoice expiry/double-tap/late/wrong-amount handling, Plan B plain invoice QR, Plan C permanently marked **REHEARSAL** mode.
4. **Identity & Multi-Identity Key Management**: Silent buyer key, "Pick a name" new seller + backup prompt, NIP-07, NIP-46 (`bunker://` + `nostrconnect://`), `nsec` last-choice with warning, `npub` view-only, Web Crypto at-rest encryption + NIP-49 `ncryptsec` backup/restore, multi-identity switcher + public-identity privacy warning.
5. **List in <1 Minute, Browse, Search, Images & Multi-Source Pricing**: Quick-list form, on-device EXIF strip & resize, Blossom BUD-02/11 multi-host upload with hash + fallback, multi-source fiat/sats quote with spread halt & expiry, pickup/shipping/digital, coarse location, browse/search/categories/"near me"/follow/save, multi-relay dedup & streaming render, Shopstr parser interop test.
6. **NIP-17 Encrypted Orders, Chat & Freeman State Machine**: Full Gamma `kind:14`/`16`/`17` over NIP-17 gift wraps, ported stock locking, pickup inspection, post-accept encrypted shipping address with local erase, cancellation, mutual dispute pause/resume/return/refund acknowledgments, idempotent out-of-order reducer.
7. **Bitcoin On-Chain Payments**: Watch-only xpub/zpub/descriptor on-device BIP-32/84 derivation, private-key rejection, first-address verify, BIP-21/321 unified QR, selectable Esplora watcher (waiting/seen+RBF/confirming/confirmed).
8. **Monero Payments (Lazy-Loaded)**: Subaddress pool / local helper seam (`cmd/receipts`), `monero:` URI + QR, tx-proof & manual confirmation, 10-conf unlock status, view-key privacy boundaries.
9. **Trust, Moderation & Spam Controls**: Factual trust panel (key age, mutual follows, signed buyer notes — no stars), WoT + newcomer discovery, optional NIP-13 PoW, rate limits, NIP-51 mute/block, NIP-56 reports (`1984`), subscribable moderation lists, unlawful-goods filter.
10. **Comprehensive Verification, Accessibility & Documentation**: Unit/property tests + known crypto vectors (NIP-01/19/44/49, BIP-21/32/84, BOLT11), 2+ real local relay processes with chaos tests, Chromium + WebKit two-browser iPhone E2E suite, security/XSS/address-swap/spend-NWC tests, `docs/DEMO.md`, updated repo docs & CI, clean-clone verification.
