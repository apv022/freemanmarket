# The counter code

One QR code that carries a whole sale. Code: `app/src/domain/checkout.js` (format), `app/src/domain/till.js` (seller), `app/src/ui/views/checkout.js` (buyer).

## Why

The first version put a listing address in the code. The buyer's phone then had to find the listing on a relay, send the seller an encrypted order, wait for the seller's phone to ask its wallet for an invoice, and wait for the answer to come back. Every one of those steps needed both phones and a relay to be healthy at the same moment, in a crowded room.

Now the seller's phone does its part before anyone scans. The link carries the item, the price, the seller's own invoice and a signature. The buyer's page can show it, open a wallet and prove payment with no relay at all.

## Link

`https://<host>/#p/<payload>`

Everything after `#` stays in the buyer's browser. The host never sees it. `payload` is RFC 4648 base32 without padding, in capitals, because a QR code stores capitals and digits in about two thirds of the space of mixed case.

## Payload, version 1

| Field | Size |
|---|---|
| version | 1 byte, value 1 |
| flags | 1 byte, bit 0 = practice |
| seller's Nostr public key | 32 bytes |
| signature | 64 bytes |
| created_at | 4 bytes, big endian |
| listing `d`, title, price, currency, seller name | text each |
| invoice (or, for practice, a payment hash) | see below, or 32 bytes |
| verify URL | 1 byte split flag, then one or two texts |
| relay hints | 1 byte count, then texts, at most 4 read |

*Text* is a length and UTF-8 bytes. The length is one byte, or 255 followed by two bytes. The *invoice* is its human-readable prefix as text, the number of 5-bit symbols in two bytes, then the symbols packed into bytes. Its checksum is dropped and worked out again. A verify URL that contains the payment hash is stored as the text before and after it.

## Signature

The seller signs an ordinary Nostr event, so any signer works (this phone's key, Amber, a browser extension):

- kind `20402`, never sent to a relay
- tags `[["a", "30402:<seller>:<d>"]]`
- content: JSON array `[1, practice, title, price, currency, sellerName, invoice, verifyUrl, relays]`

The buyer's page rebuilds the event and checks it. It refuses a bad signature, an invoice with no amount or a fraction of a sat, and an invoice that differs from a price in sats. For a price in dollars the page shows the sats that will leave the wallet.

What the signature proves: the holder of this Nostr key made this offer with this invoice. It does not prove the key belongs to the person holding the phone.

## Paid

The buyer's page turns green for one of two reasons:

1. The wallet's server (LUD-21 `verify`) returns the preimage and its SHA-256 is the invoice's payment hash. A bare `settled: true` is not enough.
2. A private message signed by the seller's key says so. If the seller marked it by hand, the page says that.

A page that first sees the sale already paid doesn't go green. It says the code was already used. Otherwise a photo of an old code would be a free Paid screen. The page remembers, on that phone, that it saw the sale open.

The seller's phone asks its own wallet: `lookup_invoice` over a receive-only NIP-47 connection, or LUD-21 `verify` for a Lightning address. Every invoice stays on the phone and is asked about until the wallet says it was paid or ran out. No answer is never treated as unpaid.

## Side messages

`saleKey = SHA-256("freeman-market/sale/1:" + signature + ":" + paymentHash)` is a one-sale Nostr key that only someone who saw the code can work out. Notes go through NIP-17 gift wraps between it and the seller's key: `sale_opened`, `sale_paying`, `sale_rehearsed` from the buyer, `payment_verified` from the seller. Relays see an envelope to a key used once. The buyer's notes can change the seller's status line. They can never cause Paid, except in practice, where Paid is practice too.

# Orders from an item's page

Everything is a NIP-17 private message: kind 16 for order steps, 14 for words, 17 for the buyer's receipt, in the shape Gamma Markets uses, with an `fm_action` tag naming the step. Every message has the order's id.

| `fm_action` | From | Carries |
|---|---|---|
| `create_order` | buyer | `item`, `amount` (the total), `shipping_cost` (part of that total), `currency`, `delivery` |
| `accept` | seller | `pay_to`, the Lightning address, when the wallet is one |
| `send_address` | buyer | `address`. Only counts after `accept`, and can be sent again until it ships |
| `request_payment` | seller | `payment` rows, `amount_sats`, `expiration`, `pay_to`, and `for` when it answers an `ask_invoice` |
| `ask_invoice` | buyer | nothing. The seller's phone answers each one once, by itself, for half an hour |
| `buyer_sent` (kind 17) | buyer | `payment` with the invoice and its preimage, `verify` with the wallet server's URL |
| `payment_verified` | seller | `paid_by`, `payment_hash`. The only step that makes an order paid, also after a cancel |
| `handoff`, `confirm_received`, `cancel` | either, as fits | `tracking`, nothing, `reason` (`sold_out`) |

A message is never dated before the newest one its sender has seen, so two phones with different clocks still agree on the order of things.

The seller's phone sets the price from its own listing, never from the buyer's message. The buyer's phone refuses an invoice that differs from the price.

`#/keep/<code>` is a private way back to an order: base64url of `[1, seller's key, the buyer's secret key for that seller, order id]`. It never leaves the browser, being after the `#`.

## Listings on Sol, and orders between two Anchors

- A listing for Sol is the same signed kind 30402 event as anywhere, in a Sol feed called `market` that its owner shares with chosen contacts. If it is for Sol alone it carries `["-"]` (NIP-70) and `["spec","market","sol"]`.
- Its pictures are `sol:<person>/sha256:<hash>`: bytes on that person's Anchor, readable by whoever can read the listing.
- Kind 30078 with `d` = `freeman-sol` and `["sol", <person>]`, signed by a Nostr key, says which Sol person that key belongs to. It goes only over Sol, so an order knows which Anchor to call.
- Orders and messages are the usual gift wraps (kind 1059), handed from one Anchor to the other over Sol and kept in the reader's own feed. No relay sees them. If the other Anchor is away, they wait and are tried again.
