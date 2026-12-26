# Handoff

For whoever picks this up next, person or agent. Read this, then [TASKS.md](../TASKS.md) and [AGENTS.md](../AGENTS.md).

## What this is

`app/` is the product: a static web app for selling things on Nostr and getting paid in bitcoin. The Go code in the rest of the repo is the earlier local pilot and is not part of the January 3 demo.

The demo: APV sells a pen on January 3. A stranger's iPhone scans the Pixel's screen, pays from any Lightning wallet, both phones say Paid. [DEMO.md](DEMO.md) is what APV follows on the day.

Work happens on `demo/...` branches, where the two-phone checks run. It reaches `master` only with every check green, because Vercel publishes every push to `master`. On December 23 APV said "always yes to put it live" for tested updates to this site, and nothing else. A new agent taking this over asks APV before its first push there. **It is online** since December 23, 2026 at `https://freeman.solarae.io`; after each push its `BUILD_HASH.json` is compared with a local build. Newest there, December 25: the relay manager, listing groups, a place for each listing and one backup for everything ([SOL.md](SOL.md)). Before that, a browser signer is asked about each message once, across reloads (December 24), after three minutes and a waiting bar for signer apps, on top of accounts kept apart and shop pages. Hosting steps are in [DEPLOY.md](DEPLOY.md).

Front page, APV's choice of December 23: Freeman Market listings first under "For sale", every other NIP-99 shop below under "More from Nostr", nothing hidden. A Freeman Market listing is one with the ordinary NIP-99 topic tag `["t", "freemanmarket"]`, which the app has always added. The tag only sorts the page. Any app can add it, and it says nothing about trust. The feed asks relays for that tag by name, because other shops' newest 150 would push ours out (`splitByMarket` in `src/domain/listing.js`, `startFeedSubscription` in `src/ui/app-state.js`, `src/ui/views/browse.js`).

## On someone's own Anchor, relays and markets

Since December 25, 2026 the same app also installs into Sol (`sol/`), and listings go to markets the seller picks. APV's words: "Public discovery and listing publication must be separate actions: never silently broadcast a private listing." All of it, with the rules the code keeps, is in **[SOL.md](SOL.md)**. For work anywhere in the app:

- The usual relays are `DEFAULT_RELAYS` in `src/core/relays.js`. Plebeian Market's own is one of them since December 25, 2026 (APV: "Should we not also use plebian relays for freeman"), so its shoppers see what is listed on Nostr here. To change the list, raise `RELAY_SET`, put the old one in `SETS`, and `withUsualRelays` gives the new one to everybody who never touched theirs, once. A relay somebody took out stays out.
- Checked against Plebeian's own relay program (`deploy-simple/relay` in `PlebeianApp/market`, 236c7cc): it takes listings, drafts, deletes, reviews, reports, profiles, orders and messages, and `npm run test:orders` passes on it with `FM_MARKET_RELAY=path/to/market-relay`. It refuses a listing with a bare `npub1…` in its description and a profile whose picture is inside the profile itself. The other relays still take those. The live relay itself hasn't been tried, only its code. That code is GPL-3.0: run it, copy nothing.
- Never call `pool.publish` or `deliver` without deciding the relays through `app.markets`. `null` means the usual ones, `[]` means nobody.
- Never use `location` for a link someone else opens. Use `app.linkBase()`. Never put a listing's picture in the page without `mediaSrc()`.
- `isOffline()` from `core/host.js`, not `navigator.onLine`: a page from an Anchor on the same computer works without the internet.
- Sol's tests need nothing from the website, and must stay that way.

## How a sale works

1. `src/domain/till.js` asks the seller's wallet for an invoice, signs it with the item (`src/domain/checkout.js`), and stores the sale on the phone.
2. `src/ui/views/inperson.js` shows it as a QR code. The format is in [PROTOCOL.md](PROTOCOL.md).
3. The buyer's phone opens `src/ui/views/checkout.js`. Nothing it needs comes from a relay.
4. Both phones ask the wallet's server until it shows the payment's secret. `src/main.js` puts the green screen up wherever the seller is in the app.

`src/ui/app-state.js` ties it together: accounts, relays, listings, private orders, the outbox of unsent messages.

## Accounts and My listings

APV, December 23: setup asks for the Nostr account someone already has, and makes one only if they have none. `src/ui/account.js` is the only place that signs anyone in or makes an account, and every page that needs a seller uses it. Buying never does.

- **Phone:** a `nostrconnect://` link opens a signer app such as Amber, which answers over the relays (NIP-46). A browser on Android has no extensions, and the direct Android way (NIP-55) shows a prompt for every signature, so the counter couldn't use it. A pasted `bunker://` link and a backup are the other ways in.
- **Waiting for a signer app.** A person has to switch apps, read and tap, so a signature or a private message waits three minutes (`APPROVAL_MS` in `identity.js`). After a second and a half with no answer, the black bar at the top says so and offers **Stop waiting** (`#signer-bar`). Until December 24 it gave up after 20 seconds.
- **Messages for an account in a signer app or a browser signer** go through `src/domain/inbox.js`. The app asks a person before it opens each one, so each is asked about once, four at a time, and what was read stays remembered across reloads (`inbox_done_v1`). A message somebody said no to can come back after a reload. With nobody answering, it stops asking until the page is opened again.
- **SolCrypt** (`apv022/solcrypt`, from v0.3.16, December 24) answers the same link. It shows every listing, code and order message before signing or handing it over, and never opens a private message that isn't about an order: it answers `not an order`, which the inbox remembers. Its `scripts/freeman/market.mjs` runs this site's real page against its real code. Counted there: 3 approvals for a counter sale (the code, the stock, the buyer's receipt) and 9 for an online order. So on January 3 an account made on the phone is still the quicker one at the counter.
- **Computer:** a signer in the browser (NIP-07), or the same link as a QR code. SolCrypt's extension does listings, deletes, codes, uploads and order messages from v0.3.17; 0.3.16 refused all of them, because this page asks who is signed in right before each signature and the computer's rules knew only notes. It gives its refusals a `code`, which `noFromExtension` in `identity.js` turns into the inbox's three answers. Its `scripts/browser/market.mjs` runs this page in an installed Brave: a listing, a practice sale, a sale with pretend money, Mark sold and Take down.
- We never write to an existing account's profile. We only read its name.
- With a signer app, each new counter code needs that app and a relay to answer. An account made on the phone signs by itself and needs neither.
- Several accounts can be on one phone. A listing, its codes and its orders are always signed by the account that listed it (`identity.signerFor`), so switching loses nothing.

**Every page is about the account in use** (APV, December 23: "when i get back as a new user (switch identities) my listings remains the same"). My listings, the counter and its sales, orders, Wallets, follows, hides and saved items all change with it. The work underneath covers every account: messages are read for all of them, invoices stay watched, and an order is answered and paid to the account that listed the thing (`walletFor(order.sellerPubkey)`), whoever is using the phone. So in new code, show things by `app.activeKey`, `myListings()`, `myOrders()`, and act on them by the listing's or order's own key.

- `src/domain/belongings.js` keeps wallets, lists and the counter item by public key. `''` is nobody signed in, and the first account takes that over. A phone from before this gives the one old wallet to every account that was selling with it, and a new account starts with none.
- A new account can use another's wallet with one tap ("Get paid where … does"), never by itself: a shared address lets buyers link the two. Accounts sharing a Bitcoin or Monero wallet never hand out the same address twice.
- `src/ui/switch.js` is the line that says another account has something here: on an empty My listings, on the counter's last setup step, on Orders when another account's order has news, and on the page of a thing or order that is another account's. The number on Orders counts every account, so no sale is missed.
- Relays, areas typed lately and sound belong to the phone, not to an account.

`src/ui/views/listings.js` is My listings: every NIP-99 listing by the account in use, also from other apps and from the relays in the account's NIP-65 list. An edit keeps the kind, key and `d` tag, so links and codes keep working, and carries over tags this app doesn't know (`buildListingEditTemplate`). An account made here lives only on the phone or computer it was made on, so an empty My listings says whose list it is and offers to bring the other account over with its backup (the `bring` screen in `account.js`). Take down marks it sold, sends a NIP-09 delete request, and remembers it on this phone so a relay that kept a copy can't bring it back.

Each paid counter sale is marked `offShelf` once its stock came off, so a browser that closes at that instant catches up at the next start.

The face at the top right (`src/ui/accounts-menu.js`) switches, adds and manages accounts. `src/ui/avatar.js` draws an account's own Nostr picture, or a pattern made from its key. `src/ui/views/identity.js` is the page behind it. Only an account made here gets a form for its name and picture, and saving keeps whatever else another app put in the profile. **Removing** an account takes its key, wallet, orders and messages off this device and touches nothing on Nostr. If this device has the only copy of the key, it says it's gone for good, offers a backup first, and needs a tick. It also counts live listings and open orders first. The app never writes an account's follow or mute list: those are replaced whole on every write, so an app that hasn't read all of one wipes it. Following and hiding stay on the phone.

## Wide windows

APV, December 25, 2026, about pages that were 424 px wide on a computer: "Look at Shopify ui (keep our colors and current uiux ofc)". So only the way a page uses its room follows Shopify's admin, from its public layout guide: the work in two thirds and what goes with it in one, lists across the whole width with a row for each thing, settings with their words on the left. Colors, wording, sidebar and flows are Freeman's, and nothing of Shopify's is copied.

- The rules are one block at the end of `public/style.css`, inside `@media (min-width: 1100px)`. Phones and half windows never see them.
- `src/ui/layout.js` makes the columns. `col()` is `display: contents` below 1100 px, so on a phone its contents stand on the page as if it weren't there. `.split` puts columns side by side, `.split.even` in halves, `.wide-card` draws a card around a part of a form, `.setting` is words left and controls right.
- A new page: put it in a `.split`, or in `.setup` alone for a single question, and add it to `test/phones/desktop.mjs`.
- `desktop.mjs` opens every page in real windows at 1280, 1440 and 1920 px and fails if one uses too little of its room, spills, or goes under the sidebar. Before changing a layout, run it with `PLACES=before.json`, then again after: the two files must match except for the random group ids, or something moved on a phone.
- Never judge a page from a stretched full-page picture. Whatever sticks to the window, like the sidebar, lands in the wrong place in one.

## Light, dark and the edges of the screen

- `public/theme.js` sets light, dark or like the device before the page is drawn. It is its own file because the page allows no script written inside it. The switch is in `src/ui/shell.js`.
- A chosen look says `color-scheme: only light` or `only dark`. Without "only", a browser that darkens websites by itself (Brave's night mode, Chrome's dark theme for sites) turned Light back into dark, so the button seemed dead (APV, December 25, 2026).
- The phone's own bars take the header's color (`theme-color`, from `theme.js`), or the Paid screen's while it is up. Keep the two colors there equal to `--side`.
- Every fixed or edge-to-edge part uses `--safe-top`, `--safe-bottom`, `--safe-left` and `--safe-right`, never `env()` directly: Sol's Android app gives the sizes in `--sol-inset-*`.
- In Sol's Android app, a page from another device sits between the bars, and Sol paints the bars by the phone's own light or dark setting. Choosing the other look inside Freeman can't change those two strips. That would be a change to Sol (`SolWeb.java`).
- `test/phones/look.mjs` checks all of it, with a browser that darkens pages and with a phone's bars played in.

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
npm run test:orders    # whole orders between whole apps: asleep, sold out, cancelled, cheated; and several accounts on one phone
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
node orders.mjs shots  # ordering online, from asking to arrived
node shops.mjs shots   # a shop with 45 things next to somebody selling one
node look.mjs shots    # light, dark, and a page that fills a phone to its edges
node desktop.mjs shots # every page in a computer's window, and that it uses the room
```

The Sol tests are at the end of [SOL.md](SOL.md). `.github/workflows/sol.yml` runs them.

`.github/workflows/phones.yml` runs all of the above on every push to a `demo/` branch and keeps the pictures on the `ci/screens` branch. That branch holds pictures only and is never merged.

To look at it by hand: `npm run build`, then serve `app/dist` with any static server on `localhost`. `?relays=ws://127.0.0.1:7777` picks relays, on localhost only.

## Not proved

Only real phones can answer these. The order to test them in is at the end of [DEMO.md](DEMO.md).

- That cake.cash answers payment checks the way Breez's open-source server does. The app tests this when the address is added and says so.
- That each iPhone wallet opens from the Pay button with the amount filled in.
- Vanadium on GrapheneOS. It runs web pages without a JIT. Timed on a computer with the JIT off, a sale takes the same time and a backup takes about 20 seconds, so backups run in a worker. Still to see on the phone: install, sound, screen staying on, coming back after a lock.
- Uploading a photo or video to the real picture servers. The tests use a stand-in that reads the header the way Primal's source does.
- A real signer app on a real phone. The tests use a stand-in that speaks the same protocol, and SolCrypt's own code on a computer. On the Pixel, APV signed in with SolCrypt 0.3.16, marked something sold and finished a practice sale (December 24). Still to see there: Amber.
- Public relays accepting the listings and private messages from a phone. The sale doesn't need them.
- Bitcoin on-chain and Monero on real phones.

## Who it's for

APV, December 23, 2026: "more oriented towards more peer-to-peer small-time sellers. Like it's gonna be Facebook Marketplace plus Etsy/eBay", and for "small time shops" and "people who want to have like bigger catalogs", "but not like only accommodate to that". Nothing is built for big companies: they have their own stores.

So one person selling one thing comes first, and anything for shops only shows up once there is enough to need it:

- **A shop page** (`#/shop/<nprofile>`, `src/ui/views/shop.js`). Every seller has one, with nothing to set up: name, picture, everything for sale, a search past eight things, a link and a code to put on a table.
- **Item pages** link to the shop and show up to four other things from it, under the button that buys this one.
- **The front page** gives each seller at most four places. Past that, the fourth is a card that opens their shop. Searching or filtering shows everything (`cards` in `src/ui/views/browse.js`). Lists go by when a thing first went up, so a stock change or an edit never jumps the queue (`newestFirst` in `src/domain/listing.js`).
- **My listings** looks the same up to six things. Past that, rows fold up, with a search and For sale / Sold or hidden. Stock changes with + and -, sent as a difference so a sale in the same second still counts.
- **Add another**, after listing something, keeps area, shipping and category. **Copy** keeps everything but the photos.

Not built: bringing a catalog over from Etsy or eBay, several things in one order, more than 300 things per seller (relays are asked for the newest 300). Ask APV before starting one.

## Ordering from an item's page

`src/ui/views/orders.js` is one page per order for both people: where it stands, the one thing to do next, the messages. `src/domain/order.js` turns the encrypted messages (NIP-17) into that state, and `src/ui/app-state.js` does what each phone does by itself. The messages are in [PROTOCOL.md](PROTOCOL.md).

1. The buyer asks, with no account needed. The words go as an ordinary private message too, so other Nostr apps can show them.
2. The seller says yes. The invoice goes along at once, with shipping added, and the seller's Lightning address.
3. The buyer gives an address, only now, and pays. If the invoice ran out, the buyer's phone gets a fresh one straight from the seller's Lightning address. With a wallet connection there is no address, so it asks the seller's phone, which answers by itself while it's on.
4. The buyer's phone asks the wallet server about the payment itself, so it turns green with the seller's phone off, and sends the seller a receipt.
5. The seller's phone checks its own invoices as always. For an invoice it never made, `src/domain/proof.js` decides whether the receipt can count: right amount, not used before, from the seller's own wallet server, and made for the seller's own address. Then the server itself must say it's settled. Anything less leaves the order waiting and asks the seller to look in the wallet.

When they meet in person the invoice comes only when the buyer taps Pay.

A buyer without an account gets a key made for that one seller, kept in the browser. **Keep a private link** puts that key in a link (`#/keep/...`), because phones clear old sites. Anyone with the link can read the order.

## What would stop a sale, worst first

From walking the whole path as a first-time buyer and as the seller, December 24, 2026. The goal is APV's: "customer workflow ready by jan 3", a stranger gets from start to finish alone, in person first, then online. The counter sale has no known stoppers left short of real phones. Online orders had these:

1. An invoice ran out and the buyer was stuck. **Fixed.**
2. The seller wasn't told. **Fixed while the app is open:** a bar, a sound, a count in the menu, the tab and the app's icon. A page with no server of its own can't notify anyone while it's closed, and the Orders page says so.
3. Too many turns. **Fixed:** one yes from the seller, then the buyer can finish alone.
4. Shipping was never charged. **Fixed:** a shipping cost on the listing, in the total and the invoice.
5. The order page wasn't fit for a stranger. **Rewritten.**
6. A paid buyer heard nothing until the seller's phone woke up. **Fixed** for Lightning addresses that can confirm.
7. Sold out while someone was asking. **Fixed:** the buyer sees it, and the seller has one button to say so.
8. A buyer without an account could lose the order. **Fixed** with the private link.
9. Nothing said what you need before you order. **Fixed** on the item's page.
10. Paid twice, by also paying an old invoice. **The seller is told.** Sending one back is by hand.

Still open: whether cake.cash puts the address's hash in its invoices (LUD-06). If it doesn't, a payment made while the seller's phone was off needs the seller's own tap. Refunds are always by hand.

## Known gaps

- Bitcoin on-chain and Monero are offered on item pages and orders, not in the counter code.
- Stock is counted on the seller's phone. Two seller phones with one account can oversell.
- A price in dollars needs two exchange-rate sources to agree. Sats prices need none.
- The seller's phone believes its own wallet server if it says settled without giving the secret.

Sol SDK 0.3.39 uses a followed publisher channel for the direct 0.1.1 transition. Run the disposable channel tests in docs/SOL.md before considering release. Keep hosted access and data paths unchanged. Official signing and distribution remain pending.

Use docs/SOL.md for the offline public record workflow. Default dispatch prepares only. No live release or master promotion approved here.

First Sol publication now requires green Freeman on Sol CI at the exact master source and a real direct 0.1.1 adoption and rollback using the candidate signed record.
