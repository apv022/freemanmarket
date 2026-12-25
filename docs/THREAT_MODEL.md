# Who learns what
Proposed protections unless verified in TASKS. Automated tests use regtest, signet, stagenet or fakes only (never real funds or real customer data). For the static Nostr phone web app (`app/`) threat table—covering public relays, NIP-17 metadata, spend-capable NWC refusal, invoice/address swap, iOS storage eviction, and static web host trust—see [NOSTR_PLAN.md](NOSTR_PLAN.md#11-threat-model-summary-nostr-pwa).

| Observer or failure | Boundary and user warning | Remaining harm |
|---|---|---|
| Public, peer or index | Publish minimal title, approximate area, price and sanitized images by choice. Check signatures, revisions, tombstones and age. Search locally | Copies survive removal. Image contents, habits, rare items, shop key, network endpoints and board choice can identify people. Index can omit or replay |
| Network observer | Tor public service or operator HTTPS required outside local tests. Anonymous Sol pairing hides direct addresses from contact | Timing and sizes remain. Direct HTTP reveals content. HTTPS host sees visitor IP. Tor does not cure malicious pages |
| Counterparty or seized shop | Guest order capability scoped to a conversation. Keep addresses out of public and diagnostic records. Owner device encryption and limited retention required | Seller serves guest code, sees chat and delivery details and can copy them. Disk state, backups and screenshots can survive. Pickup reveals a face |
| Sol contact | Separate consent to share or pair, no automatic promotion. Restrict feed scope and device grants | Anonymous contact still recognizes the same person certificate. A compromised own device may have synced data |
| Blockchain analyst | Fresh addresses and separate wallet. Never publish tx IDs or attach spending credentials | BTC amounts, timing, address reuse and change link people. XMR reduces public visibility, view access, endpoints and exchanges can correlate |
| Buyer, seller, arbitrator | Recheck amount and depth in owner wallet. Claims labeled. Inspect before exchange. Pause on conflicts | Seller RPC and seller UI can lie. A direct payment cannot be clawed back. Two of three can collude, missing signers can lock funds |
| Stolen device or link | Protect disk, lock browser, restrict files, back up offline, revoke sessions and lost Sol device | Bearer holder can impersonate visitor. Local account compromise exposes market identity. Wallet recovery is separate |
| Malicious input and floods | Reject oversize, duplicate and invalid actions, constrain transitions, bound image pixels and bytes, escape text and enforce CSP. No remote embeds | Moderation and resource exhaustion remain operational risks. A malicious local user can alter state |
| Poisoned update | Pin toolchain and dependencies, verify channel signer and revision, inspect source and preserve rollback backup | A trusted signer can publish harmful code. Never give market software wallet spending access |

Stop intake on incident, disconnect public service, protect backups, record minimal metadata, notify affected parties under reviewed obligations, rotate affected credentials, restore and independently reconcile receipts before reopening. No automatic re-payment on uncertainty.

### The counter code
| Attack | What happens |
|---|---|
| Someone edits a code or link to swap in their own invoice | The seller's signature fails and the page refuses to show Pay |
| Someone makes their own code, signed with their own key, and sticks it over the seller's | The page shows their name and their invoice. The buyer has to look at the screen in front of them. No software fixes this one |
| The wallet server says "paid" when it isn't | The buyer's page wants the payment's secret and checks its hash. The seller's phone checks the hash too whenever the server gives one, but believes its own wallet's server if it says settled with no secret |
| The buyer shows a fake green screen | The seller's own screen is the one that counts |
| A photo of the code is shared | Anyone can pay that invoice, once. It is the seller's money either way. After it is paid, other phones that open it see "already paid", not a green screen |
| A relay reads or drops everything | It sees an envelope to a key used for one sale. Dropping it loses the "someone is looking" line and nothing else |

### On an Anchor, and markets
| Attack | What happens |
|---|---|
| A contact opens the owner's page through Sol | Refused. Only the owner's own devices get the page or any of its endpoints. A contact can only read the shared feed and hand over an encrypted order |
| A listing or link names an address on the owner's home network | The Anchor connects only to public addresses for anything it read somewhere, checked after name lookup and on each redirect. Addresses the owner typed in are the exception |
| Another website tries to use the Anchor's endpoints | Refused by origin, and changes need a header another site can't send |
| A Sol-only listing is pushed at a relay by a bug or a restored copy | The relay pool refuses it. A listing for a private group has no such mark, because it is an ordinary Nostr event: whoever reads that relay can copy it anywhere |
| Someone claims to be a Sol contact's shop | A listing arrives in a feed signed by that Sol person, and carries its own Nostr signature. The key is tied to the person by a signed link |
| The backup file leaks | It is useless without the password. A weak password can be guessed, slowly |
| The Anchor itself is taken over | It serves the app, so it can change it. Trust it as you trust the computer |

## Residual pilot risks
English phrase checks do not identify most visual, obfuscated or contextual harm. Curated public invitations are snapshots with independently supplied URLs. Check the destination. Anonymous reports can suppress a board card until restored. The 1,000-order cap bounds count but allows resource exhaustion. Guest access is a browser bearer secret, the seller can replace the page, and the host can read stored chat. Delivery label encryption protects a copied state file without its companion key. Both normally live together. No remote deployment recommended. The receipt process limits the Market interface to one local address. The wallet daemon, receipt process and operating system are trusted. Shared-UID compromise can bypass this interface and reach test wallet files or local RPC directly. Only disposable isolated wallets in tests. Do not configure a funded wallet or a shared server.

### Linked devices
Opting in trusts the seller's entire Sol device group with order summaries and free text. The owner of a lost device should revoke it in Sol, stop the shop, check changes and retire affected registrations. Local revocation knowledge can lag. Revocation cannot retract sent content. Sharing permissions are checked before append, without atomic protection against concurrent owner changes. Never share the entire app. An attacker on a current companion can reserve stock or impersonate the shop in messages. Payment, address access, reporting handoff and resolving a dispute require the shop computer. Marking a device as Anchor does not ensure uptime. Sol feed history is persistent and is not an encrypted shop backup.
