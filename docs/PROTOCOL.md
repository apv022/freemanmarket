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
