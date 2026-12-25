# Freeman Market on your own Anchor

The same app that runs at `freeman.solarae.io`, served by a small program on a computer that runs Sol. It needs nothing from the website: the pages, the relay connections, the wallet checks and the pictures all go through that computer. Whoever pairs a phone or laptop with the same Sol opens it there too.

## Install and update

On the computer that runs Sol (Linux or macOS). The first release is v0.1.0, December 25, 2026:

```sh
curl -fsSLO https://raw.githubusercontent.com/apv022/freemanmarket/master/install.sh && sh install.sh
```

Run the same line again to update. It checks the download against the release's checksums, installs it with `sol app install`, and keeps the app's data. Then open Freeman Market from Sol's home page. A phone paired with that Sol finds it on its own Sol home page, under the Anchor's apps.

From a checkout instead: `(cd app && npm ci && npm run build) && sol/build.sh 0.1.0 && sol app install build/freemanmarket-linux-amd64`.

**Updates inside Sol** (`sol update --apps`, or Check for updates) need a signed offer from a key Sol trusts. Freeman has no such key yet. Only APV makes it, on their own computer:

1. `sol channel new freemanmarket`. It prints `Channel freemanmarket: <fingerprint>` and where the key file is. Keep that file private and backed up.
2. On GitHub, in this repo: Settings, Secrets and variables, Actions, New repository secret. Name `FREEMAN_CHANNEL_KEY_B64`, value the output of `base64 -w0 KEYFILE`.
3. The fingerprint, which is public, goes into `publisher` in Sol's `internal/daemon/latest.go` as `"freemanmarket": "<fingerprint>"`. That is a change to Sol, and every push to Sol's `main` publishes a Sol release.
4. From the next Freeman release on, `sol-channel.bin` is among its files, and any Sol from step 3 offers the update.

**Releasing:** Actions, *Release the Sol app*, Run workflow, on `master`. It never runs by itself.

## How it fits together

- `sol/` is its own Go module (Sol's SDK v0.3.34, a WebSocket library, a signature library), so the older pilot at the top of the repo is untouched. `sol/build.sh` copies `app/dist` into it.
- A Sol app's page may only talk to its own address (`default-src 'self'`), and a paired phone gets no WebSockets. So `app/src/core/solnet.js`, loaded only there, replaces `fetch` and `WebSocket`: relay traffic runs over one event stream down and ordered posts up, and everything else in the app stays as it is on the website. `sol/host/bridge.go` is the other end.
- `sol/host/host.go` lets in the owner's own devices and nobody else. A contact asking for the page gets a refusal, because the page is the owner's.
- `sol/host/guard.go`: an address that came from a listing or a link must be a public one, checked after name lookup and after every redirect. Only what the owner typed in (a relay, a Monero helper) may be on the home network.
- `sol/host/market.go` is the Sol market: a feed `market` shared with the contacts the owner picks, and direct deliveries for orders. Pictures of Sol listings are kept on the Anchor and fetched by the contacts who can see the listing.

## Markets

`app/src/domain/markets.js`. A market is a named group of relays.

| Market | Who sees a listing there | Where it exists |
|---|---|---|
| Sol | Contacts the owner switched on under *Who sees what you list on Sol*. Nobody at first | Only inside Sol |
| Nostr | Everyone | Everywhere. Inside Sol nothing is sent to or asked of its relays until the owner looks at it, lists there, or opens the counter |
| Your own groups | Whoever can read those relays | Everywhere |

Rules the code keeps, each with a test (`test/unit/markets.test.mjs`, `test/sol/anchors.mjs`):

- **Looking is not listing.** Switching markets sends nothing.
- A listing remembers its markets. Every later change, sale, delete and order goes to those and no others.
- An empty list of relays means nobody. It never falls back to the usual relays.
- Inside Sol a new listing is ticked for Sol only. On a website with no groups nothing changed: one market, Nostr.
- A listing for Sol alone carries `["-"]` and `["spec","market","sol"]`, and the relay pool refuses to send such an event anywhere else, whoever asks.
- Leaving a market sends a delete request there. A relay may keep a copy anyway, and a contact may too.
- A relay in both a group and Nostr is open to everyone. The relays page says so.

## Counter sales and links

A code has to open on a stranger's phone, and an Anchor's address opens on nobody else's. So codes and links use a public copy of the app: `freeman.solarae.io` unless Settings names another one. The item and invoice are signed inside the code, so any copy works. If no public copy is up, the **Lightning wallet** code needs none, and *Check everything* says so.

## Moving

*Network, Move or back up* makes one file with accounts and their keys, listings, orders, wallet receive settings, relays, groups and settings. AES-256-GCM with a random key, which is locked with the password by NIP-49 (`app/src/core/portable.js`). The Anchor can keep a copy, and can't open it. Opening one adds to what is there and replaces nothing. Not in it: keys that live in a signer app or extension, and the picture files of Sol-only listings.

Use one copy at a time for selling: two copies count stock separately.

## Tests

```sh
cd sol && go test -race ./...                    # the Anchor's program
sol/build.sh 0.1.0                               # after building app/
export SOL_BIN=... SOL_BUNDLE=$PWD/build/freemanmarket-linux-amd64
sudo env SOL_BIN=$SOL_BIN SOL_BUNDLE=$SOL_BUNDLE unshare -n sh -c 'ip link set lo up; cd app/test/sol && node anchors.mjs shots'  # no internet at all
SOL_BIN=... KEEP_GOMODCACHE=$(go env GOMODCACHE) app/test/sol/install.sh
```

`anchors.mjs` runs two people with a real Sol each, two separate relays, a website copy and Ann's own second device. `.github/workflows/sol.yml` runs all of it.

## Not proved

- Any of it on a real phone or over a real network: the Sol app on the Pixel opening the Anchor's copy, over Tor or away from home.
- macOS. It is built for it and never ran there.
- Sol's own updater with the real key. A practice run with a throwaway key took 0.1.0 to 0.1.1.
- A contact whose Anchor is off for days. Orders wait in a queue and are tried again.
