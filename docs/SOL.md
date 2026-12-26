# Freeman Market on your own Anchor

The same app that runs at `freeman.solarae.io`, served by a small program on a computer that runs Sol. It needs nothing from the website: the pages, the relay connections, the wallet checks and the pictures all go through that computer. Whoever pairs a phone or laptop with the same Sol opens it there too.

## Install and update with Sol 0.3.39 or newer

Public v0.1.1 is a direct install. The signed upgrade below is staged pending
the official publisher and a reviewed channel host. There is no Freeman APK.
The phone opens the paired web UI on its authorized computer, which holds
the installed software and performs updates.

Once announced, verify the channel link and public fingerprint through an
independent maintainer communication. On the host, back up the Sol profile
and confirm it restores in isolation. Follow and inspect the release.

```sh
sol do sol.apps.follow --link "$VERIFIED_LINK"
sol do sol.apps.available
sol apps
```

For a **new installation** only, use the exact reviewed sequence.

```sh
sol do sol.apps.install --id freemanmarket --channel "$FINGERPRINT" --seq "$SEQUENCE"
```

For a **direct 0.1.1 installation**, use the signed 0.1.2 transition while
it is the channel offer. Review the preview, including the existing paired UI,
feeds, blobs, people and dial privileges. The second command requires its
exact offer digest. Leave the installation alone if the version, publisher
or permissions differ. Do not uninstall to work around a refusal.

```sh
sol app adopt freemanmarket 0.1.1 "$FINGERPRINT"
sol app adopt freemanmarket 0.1.1 "$FINGERPRINT" "$OFFER" paired-ui
sol update --app freemanmarket --check
sol update --apps
```

For rollback to the preceding compatible build use
`sol do sol.apps.rollback --id freemanmarket`. Verify the previous version
and local state. Stop trusting updates with
`sol app revoke-updates freemanmarket "$INSTALLED_VERSION"`.
Changing publisher requires separate review. The legacy checksum installer
is limited to direct 0.1.0 and 0.1.1, without automatic enrollment.

## Publisher checklist

1. Confirm the existing protected signing authority for the sol-release
   environment and independently review the public `FREEMAN_PUBLISHER`
   repository variable. Use offline signing below or the established `FREEMAN_CHANNEL_KEY_B64` secret.
   Without the pin and an authorized signer, hold publication. No Sol source change or central listing.
2. For the first bridge, compare the complete app and host to the original
   direct release and review SDK and packaging changes. Run Freeman on Sol CI
   including the pinned original package, rollback and paired update.
   Set `FREEMAN_REVIEWED_BRIDGE_SHA` only for the exact reviewed source.
   The 0.1.2 workflow uses Sol channel publish and independent signature and
   artifact verification because 0.1.1 had no previous signed record.
3. Only the owner runs Release the Sol app on master. Check the published
   tag, provenance and all four native bundles. Import the record on the
   designated Sol distribution node with `sol channel import sol-channel.bin --name freemanmarket`.
   HTTPS release mirrors carry the archives. Verify `sol channel list`,
   test from a separate node, and announce the authenticated link.
   Keep the bridge available until direct users have adopted. Later offers
   supersede it, so late adopters require a separate compatible migration.
4. Subsequent 0.1.x builds use solpublish sign and verify against the
   preceding signed record. Review rollback and schema compatibility before
   setting `FREEMAN_NO_DATA_CHANGE_SHA` to an exact commit. Without it,
   hosted one-tap updates stay unavailable. Import each verified record.
   Rehearse without production secrets in a clean checkout with the app built,
   a fresh RUNNER_TEMP, then `sol/sdk-tools.sh && sol/test-channel.sh`.

## How it fits together

- `sol/` is its own Go module (Sol's SDK v0.3.39, a WebSocket library, a signature library), so the older pilot at the top of the repo is untouched. `sol/build.sh` copies `app/dist` into it.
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

### Keep the key on the signing machine

The owner can choose **prepare** (the default) to build and attest unsigned
archives from master without signing or publishing. Verify all four digests,
the source commit and provenance before approval. On the protected signing
machine, with the same reviewed checkout and prebuilt SDK tools, set
FREEMAN_PUBLISHER and REVIEWED_BRIDGE to the confirmed public fingerprint
and reviewed commit respectively for 0.1.2. For later releases set
PREVIOUS_RECORD to the authenticated last record and REVIEWED_COMPATIBILITY
only for a reviewed reversible upgrade. In an empty directory containing the
four reviewed archives, use the following from the repository root.

```sh
sol/offer.sh "$SOL_TOOL" "$PROTECTED_KEY_FILE" "$VERSION" "$ARCHIVE_DIR"
base64 -w0 "$ARCHIVE_DIR/sol-channel.bin"
```

SOL_TOOL names the trusted Sol CLI with its -bridge-check and -publish
siblings built by sol/sdk-tools.sh. Only the public record goes in the
**offline** dispatch. CI rebuilds and verifies it against the same public
pin, reviewed compatibility and four artifacts before publication. A changed
master requires a fresh review. The **protected** mode is reserved for
an existing authorized Actions signer. Never transfer a private key to use it.
