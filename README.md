# Freeman Market

A peer-to-peer marketplace for Sol and Nostr. Show a buyer a checkout code at your table and receive payment in your own wallet.

**Payments are direct and final.** Money goes straight from the buyer's own external wallet (Bitcoin Lightning, Bitcoin on-chain, or Monero) to the seller's wallet. There is **no refund button, no escrow, and no custody**. Freeman Market never asks for wallet seeds and refuses any wallet connection that can spend. Meet in person and inspect before paying, or only send what you can afford to lose. Automated tests use regtest, signet, stagenet, or fakes only.

## Practice a sale

The [Sol release](https://github.com/apv022/freemanmarket/releases/tag/v0.1.1) runs on Linux and macOS. For a rehearsal, open **Sell in person**, choose **Practice** and set a price. The buyer sees the shop and amount before choosing **Pretend to pay**. Yellow confirmation screens mean no funds moved.

<p align="center">
<a href="docs/tour/freeman-seller-light.webp"><img src="docs/tour/freeman-seller-light.webp" alt="Seller checkout for a clay cup" width="23%"></a>
<a href="docs/tour/freeman-buyer-light.webp"><img src="docs/tour/freeman-buyer-light.webp" alt="Buyer confirms 12,500 sats" width="23%"></a>
<a href="docs/tour/freeman-paid-light.webp"><img src="docs/tour/freeman-paid-light.webp" alt="Buyer practice receipt" width="23%"></a>
<a href="docs/tour/freeman-counter-light.webp"><img src="docs/tour/freeman-counter-light.webp" alt="Seller ready for the next customer" width="23%"></a>
</p>

*Browser client built from v0.1.1 with two phone-sized windows, a local relay and a fictional shop. [See the walkthrough](https://solarae.io/freeman-market/).*

## Phone web app on Nostr (`app/`)

Static HTML/CSS/JS PWA with zero required server, zero third-party CDNs, strict CSP, and reproducible builds:

```sh
cd app
npm ci --ignore-scripts
npm run build        # emits app/dist + SHA-256 BUILD_HASH.json (under 180 KB gzip first load)
npm test             # unit + crypto vectors + Shopstr interop + 2-relay chaos + Chromium (iPhone & Android) & WebKit E2E
```

Host `app/dist/` on any static HTTPS server (or serve locally to test), open **Sell in person**, and follow [the January 3 demo playbook](docs/DEMO.md). See [the Nostr architecture plan](docs/NOSTR_PLAN.md) for event schemas, payment flows, threat model, and sovereignty controls (bring-your-own relay hints & zero-relay signed listing links).

## On your own computer, with Sol

The same app installs into [Sol](https://github.com/apv022/sol) and then needs no website: list for people you know, for your own relays, or for everyone on Nostr. How to install, update and move: [docs/SOL.md](docs/SOL.md).

---

## Optional Go computer helper / legacy local shop

Linux, Git and Go 1.24 or newer. No Node.js needed to run the Go binary or the isolated watch-only `cmd/receipts` helper.

```sh
git clone https://github.com/apv022/freemanmarket.git
cd freemanmarket
sh scripts/build.sh
FM_DEMO_UNPAIRED=1 sh scripts/demo.sh
```

Choose **System**, **Light** or **Dark** at the bottom of the sidebar or in the menu on smaller screens. The browser remembers your choice separately for each shop address and workspace. System follows your device.

1. Open [Alice's workspace](http://127.0.0.1:7420/#/sell). List a desk in Surrey. Start with a title, price and town. Choose the correct condition and category. Review what the picture shows. Location metadata is stripped, a house number in the picture is still visible.
2. On the same computer, open [Alice's public shop view](http://127.0.0.1:7422/) in a different browser window. Search for the desk, open it and send a request. Save the shop URL. **My orders** in this browser remembers access. Anyone with this browser profile may impersonate the buyer. Clearing site data loses access.
3. In Alice's workspace open **Orders**, refresh, choose the desk, reply and accept. Refresh the buyer's page. Try **Something went wrong**. Both people must agree to resume or cancel. For pickup the buyer must inspect the item before a payment request. Agree on a public meeting window privately. Cancel a no-show before requesting funds.
4. For actual practice settlement follow [the wallet rehearsal](docs/REHEARSAL.md). A seller requests the agreed amount, the buyer sends from a separate wallet, and the seller checks again before reporting handoff. The buyer acknowledges receipt and can leave one rating. A report of payment or dispatch is a claim. Disputes pause the workflow and cannot move or recover coins.
5. Try **Ship from stock** with an item code, count, service area, postage, handling time and returns. List variations separately. Enter fictional delivery details as buyer after acceptance. The seller can open the label and enter a tracking reference. The order clears the label at completion or cancellation. Copies in backups or made by recipients may persist. For a problem before closure, report it, discuss a return and acknowledge any separate refund. There is no carrier or refund automation.
6. Try **Incoming batch** with 0 inspected and 200 expected. Include delivery range, importer, duties, safety and warranty in the terms. Request one. In Orders record 120 inspected arrivals. Only then accept. Remaining offers show 119 ready and 80 expected. Negotiate changed terms through a new request. There is no split shipment or automatic customs check.

**Stop** with Ctrl-C. Restart with the same command to keep both shops. Alice and Bob start independently with the environment flag on a fresh directory. Without it the demo also pairs the original private trading clients. The older Messages workflow has its own reserve and sold steps, signed revision exchange, encrypted direct messages and optional amount-tagged test requests. Its payment observations differ from the guest checkout. Use Orders for the new flow.

## Community boards

In Alice's **Community** copy a public listing invitation. Open [Bob's Community](http://127.0.0.1:7430/static/shop.html#board), paste it and review before selecting **Add to board**. Search [Bob's board](http://127.0.0.1:7432/#board). Follow saves a shortcut on that site's home page. Leave, block or report independently on each board. A reason-only report hides the offer there until curator review. The shop survives. Listings are signed snapshots. The curator supplies the destination and can omit, redirect or leave stale offers. Check the shop before ordering. Seller-hosted feedback can be manipulated. Do not rely on a rating as proof.

Lawful offers only. Exploitation, weapons, drugs, stolen goods and fraud are prohibited. An English text filter and manual review cannot establish safety or legality. No commercial launch is authorized.

## One owner and optional Sol

```sh
./dist/freemanmarket -data "$HOME/.local/share/freemanmarket" -name "Practice shop" -shop 127.0.0.1:7422
```

Stop the demo first. Owner workspace uses port 7420. The shop is off unless specified. Keep the program running on your always-on computer to serve the catalog when another device sleeps. These links stay local. **Never publish the owner workspace, peer port, wallet ports or Sol API.** The dedicated shop listener is the only candidate for Sol's public service feature, subject to security and deployment review. No live service was published.

[Sol setup and boundaries](docs/REHEARSAL.md) explain the optional connection. Open **Sol messages** to talk to a paired contact. Both people’s devices retain the signed history. Community can save a public listing to your devices and send a private notice. With order sync enabled, Device orders lets a second Sol device accept, message or pause while the Anchor manages stock and settlement. Older private threads remain separate. No APK, automatic catalog merge or global person search.

## Back up, restore and update

Stop the seller first. Use private, encrypted storage. Back up the **entire** data directory including identity.json, state.json, photos and delivery.key if present. Demo owners live in demo/alice and demo/bob. This example makes a private copy of Alice and opens it on different ports. Choose a new target and keep the original stopped. A different origin does not restore a guest browser's keys.

```sh
umask 077
backup=$(mktemp -d "$HOME/freeman-backup.XXXXXXXX")
cp -a demo/alice "$backup/alice"
restore=$(mktemp -d "$HOME/freeman-restore.XXXXXXXX")
cp -a "$backup/alice" "$restore/alice"
./dist/freemanmarket -data "$restore/alice" -ui 127.0.0.1:7620 -p2p 127.0.0.1:7621 -shop 127.0.0.1:7622
```

Compare your listings and order history at [the restored workspace](http://127.0.0.1:7620/). Never run two writers for one shop. Reconcile all transactions independently after rollback. Returning to the original guest origin is necessary for browser access. Wallet backups, Sol registration and Sol device recovery are separate. Follow the wallet's own recovery procedure on clean equipment. Never put a seed or view key in Freeman.

For updates inspect the incoming revision and its source, stop the service, make a fresh backup, then run `git pull --ff-only` and `sh scripts/build.sh` in a clean checkout. Start on a copy first. The pilot directory upgrades on open, retaining identity and supported history and dropping unsupported payment configuration. Unsupported local offers get a new signed revision. Older peers can reject extended listing fields. Roll back only by restoring the matching binary and untouched backup. A backup may contain chat, wallet connection secrets and past labels. Limit retention and access.

## Verify

`go test -race ./...` runs the default tests. Live binary adapters and browsers are opt-in. For the complete isolated run use a **fresh checkout** and [these exact requirements](docs/REHEARSAL.md). See [the work ledger](TASKS.md), [vision](docs/VISION.md), [evidence](docs/RESEARCH.md), [plan](docs/PLAN.md), [decisions](docs/DECISIONS.md) and [threats](docs/THREAT_MODEL.md).

## License

[AGPL-3.0-only](LICENSE). A host must offer corresponding source for the version people interact with, including changes. The development UI links to this branch. Replace that link with the exact corresponding source when hosting a modified build. See [provenance](docs/LICENSES.md).
