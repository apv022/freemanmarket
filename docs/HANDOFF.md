# Handoff

For whoever picks this up next, person or agent. Read this, then [TASKS.md](../TASKS.md) and [AGENTS.md](../AGENTS.md).

## What this is

`app/` is the product: a static web app for selling things on Nostr and getting paid in bitcoin. The Go code in the rest of the repo is the earlier local pilot and is not part of the January 3 demo.

The demo: APV sells a pen on January 3. A stranger's iPhone scans the Pixel's screen, pays from any Lightning wallet, both phones say Paid. [DEMO.md](DEMO.md) is what APV follows on the day.

Work happens on `demo/...` branches, where the two-phone checks run. It reaches `master` only on APV's own yes, asked for each time, because Vercel publishes every push to `master`. **It is online** since December 23, 2026 at `https://freeman.solarae.io`; its `BUILD_HASH.json` matched a local build of `6d4aa56`. Hosting steps are in [DEPLOY.md](DEPLOY.md).

Front page, APV's choice of December 23: Freeman Market listings first under "For sale", every other NIP-99 shop below under "More from Nostr", nothing hidden. A Freeman Market listing is one with the ordinary NIP-99 topic tag `["t", "freemanmarket"]`, which the app has always added. The tag only sorts the page. Any app can add it, and it says nothing about trust. The feed asks relays for that tag by name, because other shops' newest 150 would push ours out (`splitByMarket` in `src/domain/listing.js`, `startFeedSubscription` in `src/ui/app-state.js`, `src/ui/views/browse.js`).

## How a sale works

1. `src/domain/till.js` asks the seller's wallet for an invoice, signs it with the item (`src/domain/checkout.js`), and stores the sale on the phone.
2. `src/ui/views/inperson.js` shows it as a QR code. The format is in [PROTOCOL.md](PROTOCOL.md).
3. The buyer's phone opens `src/ui/views/checkout.js`. Nothing it needs comes from a relay.
4. Both phones ask the wallet's server until it shows the payment's secret. `src/main.js` puts the green screen up wherever the seller is in the app.

`src/ui/app-state.js` ties it together: accounts, relays, listings, private orders, the outbox of unsent messages.

## Accounts and My listings

APV, December 23: setup asks for the Nostr account someone already has, and makes one only if they have none. `src/ui/account.js` is the only place that signs anyone in or makes an account, and every page that needs a seller uses it. Buying never does.

- **Phone:** a `nostrconnect://` link opens a signer app such as Amber, which answers over the relays (NIP-46). A browser on Android has no extensions, and the direct Android way (NIP-55) shows a prompt for every signature, so the counter couldn't use it. A pasted `bunker://` link and a backup are the other ways in.
- **Computer:** a signer in the browser (NIP-07), or the same link as a QR code.
- We never write to an existing account's profile. We only read its name.
- With a signer app, each new counter code needs that app and a relay to answer. An account made on the phone signs by itself and needs neither.
- Several accounts can be on one phone. A listing, its codes and its orders are always signed by the account that listed it (`identity.signerFor`), so switching loses nothing.

`src/ui/views/listings.js` is My listings: every NIP-99 listing by any account on the phone, also from other apps and from the relays in the account's NIP-65 list. An edit keeps the kind, key and `d` tag, so links and codes keep working, and carries over tags this app doesn't know (`buildListingEditTemplate`). An account made here lives only on the phone or computer it was made on, so an empty My listings says whose list it is and offers to bring the other account over with its backup (the `bring` screen in `account.js`). Take down marks it sold, sends a NIP-09 delete request, and remembers it on this phone so a relay that kept a copy can't bring it back.

Each paid counter sale is marked `offShelf` once its stock came off, so a browser that closes at that instant catches up at the next start.

The face at the top right (`src/ui/accounts-menu.js`) switches, adds and manages accounts. `src/ui/avatar.js` draws an account's own Nostr picture, or a pattern made from its key. `src/ui/views/identity.js` is the page behind it. Only an account made here gets a form for its name and picture, and saving keeps whatever else another app put in the profile. **Removing** an account takes its key, orders and messages off this device and touches nothing on Nostr. If this device has the only copy of the key, it says it's gone for good, offers a backup first, and needs a tick. It also counts live listings and open orders first. The app never writes an account's follow or mute list: those are replaced whole on every write, so an app that hasn't read all of one wipes it. Following and hiding stay on the phone.

## Photos, videos, areas, dropdowns

- `src/ui/photo.js`: up to 8 photos and 2 videos. Photos are redrawn on the phone, which drops location data. If no server takes them, a small copy of the main one goes inside the listing.
- `src/domain/video.js` cleans a video without re-encoding: it keeps the boxes a player needs and zeroes everything else, including extra tracks. A file it can't read through is refused. 100 MB and 90 seconds at most, both our choice (`LIMITS` in `rules.js`). A video never holds up a listing: the seller can always go on without it.
- A video goes in an `imeta` tag with `m video/mp4`, never in an `image` tag. Checked December 24, 2026 in their source: Shopstr and Plebeian Market draw every `image` tag as a picture, so a video there shows as a broken one. They show our photos and ignore the video. With no photo, the video's first frame is the photo.
- iPhones can film in HEVC, which some phones and computers can't play. The app says so when one is added, and a buyer who can't play it gets a link.
- `src/domain/media.js` uploads to Blossom servers. Primal reads only ordinary padded base64 in the `Authorization` header, not the URL-safe kind BUD-11 asks for (its issue 2), so ordinary comes first and the strict spelling is the second try. Until December 24 every upload to Primal was refused. Primal publishes no size limit; its sample settings allow 10 GB.
- `src/domain/area.js` and `public/towns.txt` (19,802 towns, from GeoNames, made by `scripts/towns.mjs`): an area is a town, and the `g` tag is that town's middle, never the person's position. Near me asks for the position only when tapped and keeps it on the phone.
- `src/ui/select.js` is our own dropdown. Focus stays on the button, so keyboards and screen readers work as with a normal one.

`src/pay/lightning.js` is the only code that talks to wallets, and it refuses any connection that can spend.

## Rules that must not break

- Never green without the wallet's word or the seller's own tap, and the tap says it was a tap.
- No answer from a wallet is not "unpaid".
- Practice mode is yellow and black stripes. Never green, never a tick.
- No keys, wallet strings or real addresses in the repo or in logs. Tests use test money only.
- Copy lives in `src/i18n/en.js`. Plain words, short.
- The large drawing and the hand icon are APV's. Resize them, don't redraw them.

## Build and test

```sh
cd app
npm ci --ignore-scripts
npm run build          # app/dist, same bytes every time
npm run test:unit
npm run test:chaos     # relays that lie, flood, drop and die
```

Real Lightning on one machine, with test money. About two minutes the first time:

```sh
GOBIN=$HOME/fm-tools go install github.com/btcsuite/btcd@v0.24.2
# lnd v0.18.5-beta from github.com/lightningnetwork/lnd/releases, put `lnd` in ~/fm-tools
export FM_BTCD_BIN=$HOME/fm-tools/btcd FM_LND_BIN=$HOME/fm-tools/lnd
npm run test:ln        # the seller's logic against two real nodes
cd test/phones && npm ci && npx playwright install chromium webkit
node phones.mjs shots  # Pixel-sized Chromium sells to iPhone-sized WebKit, with pictures
node more.mjs shots    # shipping, wallet connections, backup, small screens
node accounts.mjs shots # signing in, switching, My listings, with a stand-in signer app
node shop.mjs shots    # managing accounts, photos, videos, areas, dropdowns
```

`.github/workflows/phones.yml` runs all of it on every push to a `demo/` branch and keeps the pictures on the `ci/screens` branch. That branch holds pictures only and is never merged.

To look at it by hand: `npm run build`, then serve `app/dist` with any static server on `localhost`. `?relays=ws://127.0.0.1:7777` picks relays, on localhost only.

## Not proved

Only real phones can answer these. The order to test them in is at the end of [DEMO.md](DEMO.md).

- That cake.cash answers payment checks the way Breez's open-source server does. The app tests this when the address is added and says so.
- That each iPhone wallet opens from the Pay button with the amount filled in.
- Vanadium on GrapheneOS. It runs web pages without a JIT. Timed on a computer with the JIT off, a sale takes the same time and a backup takes about 20 seconds, so backups run in a worker. Still to see on the phone: install, sound, screen staying on, coming back after a lock.
- Uploading a photo or video to the real picture servers. The tests use a stand-in that reads the header the way Primal's source does.
- A real signer app. The tests use a stand-in that speaks the same protocol. On the Pixel, still to see: that Vanadium opens Amber from the link, and that the page is still connected on the way back.
- Public relays accepting the listings and private messages from a phone. The sale doesn't need them.
- Bitcoin on-chain and Monero on real phones.

## What would stop a sale, worst first

From walking the code as a first-time buyer and as the seller, December 24, 2026. The goal is APV's: "customer workflow ready by jan 3", a stranger gets from start to finish alone, in person first, then online. The counter sale has no known stoppers left short of real phones. Online orders do:

1. **An invoice runs out and the buyer is stuck.** The order page shows a dead invoice with no way to ask for another.
2. **The seller isn't told.** A new order makes no sound, no banner and no count in the menu.
3. **Too many turns.** Ask, accept, address, invoice, pay: both people have to come back each time. Collecting in person also needs the buyer to press "inspected" before the seller can ask for money.
4. **Shipping is never charged.** The form has no field for it and the total leaves it out.
5. **The order page isn't fit for a stranger.** Raw words like `payment_requested`, no QR for a computer, no check that the invoice matches the price, no green screen, and a pause-and-propose panel nobody would understand.
6. **A paid buyer hears nothing until the seller's phone wakes up,** though the buyer's page could check the payment itself.
7. **Sold out while someone was asking:** the seller gets an error and the buyer gets silence.
8. **A buyer without an account can lose the order.** Safari clears a site's data after about a week without a visit, and there is no private link to come back with.
9. **Nothing says what you need before you order:** a Lightning wallet, and that the seller has to be around to answer.
10. **Paid twice** is only possible by paying an old invoice too, and the seller isn't told if it happens.

Checked and fine: addresses and messages only leave the phone encrypted to the other person (NIP-17). Out of reach for a page with no server of its own: a notification while the app is closed.

## Known gaps

- Bitcoin on-chain and Monero are offered on item pages and orders, not in the counter code.
- Stock is counted on the seller's phone. Two seller phones with one account can oversell.
- A price in dollars needs two exchange-rate sources to agree. Sats prices need none.
- The seller's phone believes its own wallet server if it says settled without giving the secret.
