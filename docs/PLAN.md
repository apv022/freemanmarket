# Build order and contract • 22 December 2026

## Risk probes before code

* Read-only Sol e80b2bf, Go 1.27.5, ran `go test -mod=readonly ./internal/e2e -run '^Test(PublicOnion|AnonymousContact)$'`. Passed using Sol's **fake Tor**. Stranger could reach distinct public listener, not a contact-only endpoint. No global stranger search or live onion proved.
* Temporary loopback HTTP server and fresh pinned Chromium opened /shop#offer. Server received /shop, browser retained #offer and reported secure context and Web Crypto. This proves local link mechanics only. System Chromium timed out choosing the pilot photo, packaged Chromium passed unpaired smoke.
* Original two-process payment test with Core 29.0 and Monero 0.18.5.5 local regtests passed wrong-amount, unconfirmed, mined, hand receipt and cancel paths. RPC test uses unrestricted disposable wallets, not proof of a restricted production watcher.
* Temporary Core regtest generated independent test wallet public keys and createmultisig bech32 addresses for 2/2 and 2/3. Quorum table exercise: seller+buyer works for both, either+mediator works only for 2/3, one silent signer blocks 2/2, simultaneous absent party and mediator block both. Address creation does not prove spends, safe deposits, dispute fairness or restore. Reject both for product until independent review. Reject XMR threshold integration at upstream experimental warning. Inspection and staged no-advance reservations have zero funds locked at every crash boundary, but cannot compensate a completed transfer. Exercise disputes before handoff.

## Components and trust boundaries

    seller browser -> private localhost UI (per-run token) -> locked state + signed offers
    paired pilot   -> existing signed sync / sealed chat  -> same inventory
    stranger browser -> dedicated guest listener          -> scoped order operations
    optional Sol public service -> guest port only         -> no owner credentials
    seller check -> loopback owner wallet RPC -> observation only
    buyer -> independent wallet -> isolated test chain

One writer per data directory. Host the binary on the seller's own always-on machine. App API cannot dial strangers. Use public service admin action by owner only. External app can use /v1/whoami and /v1/people privately, append minimal public snapshots to a private signed feed and notify inbox. Later use events to merge device views, blobs for images and contact-only dial for paired chat. Publish signed software through Sol channels only on approval. Proposal for Sol, here only: grant a manifest-scoped, separately bound public handler with explicit approval, size and rate budget, revocation and no self headers. Add scoped, consented public catalog fetch, never arbitrary networking. No changes to Sol.

## Formats and transitions

Keep signed v1 (kind,author,id,rev,time,body,sig), highest valid revision, terminal tombstone, existing thread roles and sealed messages. Add optional fields to private state, default absent orders to empty, preserve identities and unrelated history. Never rewrite someone else's signature. Drop unsupported settings and quarantine incompatible offers, reissue local revisions as needed. Backup first, never downgrade a live directory. New shop API is independent of strict pilot peers. JSON UTF-8, bounded fields, no ambient browser cookies, random buyer capability in authorization header, public catalog only own available inventory. Require current version for changes, reject stale, unauthorized and out-of-order actions. Guest reads one order, owner sees queue. No key or capability in URLs or logs.

* Guest requests a listed item, both may message. Seller accepts against current availability, either may cancel before exchange. Inspection path requires buyer assent before seller handoff. Either can dispute before close, freeze routine actions until both agree to resume or cancel. No funds held. Seller reports dispatch or handoff, buyer acknowledges receipt, then may review once. Completion never implies chain settlement. Return or refund requires separate acknowledgement, unresolved cases stay open.
* Seller quotes a test-network amount for a fresh address after acceptance. Buyer may report sending. Seller RPC only can observe missing → partial / exact pending / extra / ambiguous → enough depth. Expired and reversed receipts require review. Recheck before dispatch. Never accept a claim as evidence. Legacy pilot retains requested → buyer_reported → seen → confirmed, seller-attested received, cancel or expiry, see msg.go. Treat seller statuses as claims on other devices.
* Shipping and batch terms frozen per order. Deduct stock at acceptance, release on agreed cancellation, keep sold quantities deducted. Expected quantity cannot authorize dispatch. Reject edits while committed. A carrier reference is a claim.

## Thin slices in dependency order

1. Foundation and link trade. Remove retired currency, preserve pilot migration, apply Freeman license. Isolate public view, build owner queue, buyer chat, reservation, actual regtest check, handoff and receipt. Done when a stranger on phone width completes against seller desktop after real wallet send and private fields stay private.
2. Extend 1 with local inspection/dispute, review, shipped and imported stock, address control, lead times and tracking. Test last unit, wrong transitions, cancellation, restart, deletion, fake delivery and both dispute initiators. Done when all three paths close through UI with evidence.
3. Extend 2 with independent community discovery, moderation, block, reputation context and Sol integration. Test two curators, offline host recovery, blocked and hostile input, no private data in public paths. Done when removing a source retains shop and another source works.
4. Validate upgrade, backups, actual regtest reversals and restart, mobile/light/dark, keyboard and assistive technology, clean clone and docs. Resolve failures before push. Deferred by design: real value, in-app signing, escrow, stablecoins, store publishing, external announcements. Android binary, production indexes, FX providers, import connectors and live hosting require separate proof. See TASKS for gaps.

### Slice 1 implementation
Separate opt-in loopback shop, GET /catalog, GET or POST /order. Browser keeps a fresh 32-byte random capability per order in local storage. Server stores only SHA-256 of its hex representation as order ID. Private /api/shop requires the owner UI token. Request JSON change fields are Action, Version, Item, Revision, Text, Currency, Amount and owner ID. Tests use the seller's configured fresh address once, a one-hour deadline and explicit wallet refresh. All orders are hosted on the seller machine, including guest chat. Browser order access is lost if stored credentials are cleared. This is not end-to-end encrypted guest chat.

### Slice 2 implementation
Mode omitted for pickup, ship or import otherwise. Stock and expected are separate nonnegative counts. Variant and terms are seller text, one SKU per listing. Accept reduces inspected stock only. Arrival moves expected to inspected against a waiting request. Both sides can message. Accepted pickup requires buyer inspect before quote. Shipping requires buyer address and seller tracking reference. Delivery uses Go AES-GCM with random nonce and order-bound associated data. Ciphertext in state is erased on completion or cancellation, not from existing backups. Host has the key. Either side may dispute accepted or handoff, then both must agree on resume or cancellation. Cancellation restores inventory but never refunds money. After reported handoff only buyer can acknowledge receipt, then submit one rating. Review aggregate is hosted by seller and can be manipulated.

Regtest-only Core PSBT experiment verifies cooperation, both mediated outcomes and rejection of one signature. Restores backup under another wallet name after first signature. No transaction signing code in product. Process kill and physical recovery at every phase remain unproved. No automated returns, carrier verification or customs checks.

### Slice 3 implementation
Guest /#board searches local signed snapshots by terms and town. Curators import public invitations through Community, select or hide offers, and see reason-only reports. Guest blocking and following are stored per browser origin. A report hides a card locally pending review. Curators can restore it. Invitations include the seller document and a separate curator-selected link. Verify the destination independently. No automatic refresh, index crawling, global ban or portable trust score. An abusive reporter can hide a genuine listing. The English word filter is an initial rejection rule with both false positives and missed prohibited items.

The optional external Sol app file supplies loopback API and a scoped app token. The owner Community screen reads whoami and people count, appends a selected public signed listing revision to the owner's catalog feed, and posts a self notice. Sol handles replication. No contact details are published. This is one-way snapshot export. Order sync, contact chat, native Sol actions, remote UI, Android and app channel distribution remain open. The guest listener is separately hostable on the same machine as an Anchor. Live Tor was not used.
