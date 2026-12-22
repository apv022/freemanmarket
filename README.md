# Freeman Market

<img src="web/logo.svg" width="64" alt="Hand of the Philosophers">

A local-first marketplace for people who buy and sell directly. Each person runs their own
node: one Go binary with the web UI built in. There are no accounts, no central server and no
cloud service. Listings are signed by their seller and passed from peer to peer. Pickup and
direct payment are the default; there is no escrow or shipping.

> **Test networks only.** Never use real funds. Monero regtest uses mainnet-style addresses.

## Quickstart

Needs Go 1.24 or newer on Linux.

```sh
sh scripts/demo.sh
```

That builds `dist/freemanmarket` and starts two peers that already know each other:

- Alice: http://127.0.0.1:7420
- Bob: http://127.0.0.1:7430

List something as Alice, find it as Bob, send an inquiry, ask to reserve, then reserve and mark it
sold as Alice. Stop with Ctrl-C and run the script again: everything is still there (data lives in
`demo/alice` and `demo/bob`; delete `demo/` to start over).

To run a single node of your own:

```sh
sh scripts/build.sh                     # static binary at dist/freemanmarket
./dist/freemanmarket -name "Your name"  # UI on http://127.0.0.1:7420
```

It prints an invite code (`fm1:<key>@http://host:port`). Paste someone's invite on the
Network page to connect. To accept peers from your LAN, run with `-p2p 0.0.0.0:7421
-advertise http://<your-lan-ip>:7421`. `-connect <invite>` connects at start.

## What it does

- **Listings:** create, view, search and filter, edit, archive (and republish), delete, mark
  sold. Photos (re-encoded on upload, so location metadata is stripped), condition, category,
  price and an approximate pickup area.
- **People:** seller profiles, favorites (kept on your device), buyer inquiries as direct
  encrypted messages, and blocking a seller (their listings and messages disappear).
- **Reserve → sold or canceled:** the buyer asks, the seller reserves, then marks sold or either
  side cancels. Each side checks the other's moves, so a buyer can't mark something sold.
- **Private meetups:** exact pickup details are sent as a private message in the conversation,
  never in the public listing.
- **Ownership:** every listing is signed with the seller's key. Only the seller can edit, archive
  or delete it. A deleted listing leaves a signed tombstone so an old copy can't come back, and an
  archived listing is replaced by a signed empty version for the same reason.
- **Discovery is opt-in:** peers only pass along your address if you turn that on, and you only
  connect to peers-of-peers if you turn that on.

## Payments

Monero and Bitcoin are built in. On the Payments page a seller turns on the currencies
they accept, with their own receiving address. A listing can then say which it accepts.

Once a buyer is reserved, the seller can send a payment request. It is a clearly labeled request
with a small unique tail on the amount so the seller's wallet can tell payments apart. The buyer
pays from their own wallet; "Open in my wallet" just opens a payment link and does **not** mark
anything paid.

Payment states: `requested` → `buyer_reported` (the buyer says they sent it, which is not proof)
→ `seen` (the seller's wallet sees it) → `confirmed` (enough confirmations), or `received` (the
seller confirms by hand), `canceled`, `expired`.

Checking is read-only and optional: point Freeman Market at your own local `bitcoind`,
or `monero-wallet-rpc`. It never holds keys or sends anything.

| Currency | Networks allowed in this build |
| --- | --- |
| Bitcoin | regtest, signet, testnet |
| Monero | regtest, stagenet, testnet |

## Tests

```sh
go test ./...        # unit tests and the two-peer end-to-end test
```

The two-peer test starts two real nodes and checks publish → discover → inquire → reserve → sold,
a restart of both, that a peer can't edit or delete someone else's listing (through the API or by
pushing a forged signed copy), that archived and deleted listings stay gone after a peer
reconnects, and blocking.

To test the first-run invite flow instead of pairing on startup, use a fresh demo directory
and run `FM_DEMO_UNPAIRED=1 sh scripts/demo.sh`. Copy Alice’s invite from **Network** and
paste it into Bob’s **Network** page. The optional browser smoke test exercises this flow
when started with the same environment flag.

The payment test runs each currency on its own regtest. Point it at the wallet binaries:

```sh
FM_BITCOIN_BIN=/path/to/bitcoin/bin FM_MONERO_BIN=/path/to/monero/bin \
go test -run TestPayments -v ./e2e
```

`e2e/ui` holds an optional headless-browser click-through of the demo peers (Node, `npm ci && node smoke.js`).

## Layout

- `cmd/freemanmarket` – the binary
- `internal/market` – signing, storage, peer sync, messages, payments, local API
- `web` – the embedded UI (plain HTML, CSS and JavaScript)
- `e2e` – end-to-end tests

## License and source

Freeman Market is licensed under [GNU AGPL version 3 only](LICENSE) (SPDX AGPL-3.0-only). Hosts must provide users interacting over a network a prominent offer of the corresponding source for their running version. See [provenance](docs/LICENSES.md).
