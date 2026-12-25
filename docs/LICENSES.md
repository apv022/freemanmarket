# Dependency and rights review • 2026-12-22

APV selected AGPL-3.0-only for Freeman. No previous project license at 0656c88. All nine commits share the same APV contributor address. Tracked art is inline SVG and a synthetic gradient JPEG test fixture. No conflicting notices found. License text from https://www.gnu.org/licenses/agpl-3.0.txt. Keep source available for the exact deployed build including changes and build scripts.

No external Go module requirements. Go standard library is BSD-style with additional bundled notices. Retain toolchain LICENSE and relevant third-party notices in any distribution. Sol and currency software remain separate processes under their own licenses. No copying SDK or daemon source. Browser tooling is test only, not embedded. Lockfile declares MIT, Apache-2.0, BSD-2-Clause, BSD-3-Clause, ISC and 0BSD packages. Chromium and its bundled components have separate terms. Do not redistribute the test environment. Recheck dependencies and source offer before distributing any binaries.

## Static Nostr PWA (`app/`) dependencies • 2026-12-23

All runtime and build dependencies in `app/package.json` are pinned to exact versions with SHA-512 integrity hashes locked in `app/package-lock.json`. Every locked package is licensed under `MIT` or `Unlicense` (compatible with `AGPL-3.0-only`):

- `nostr-tools@2.26.1` (`Unlicense`) — NIP-01/19/44/49/59 primitives
- `@noble/curves@2.0.1`, `@noble/hashes@2.0.1`, `@noble/ciphers@2.1.1` (`MIT`) — Cure53-audited secp256k1/BIP-340 Schnorr, SHA-256/RIPEMD-160, ChaCha20/scrypt
- `@scure/base@2.0.0`, `@scure/bip32@2.0.1`, `@scure/bip39@2.0.1` (`MIT`) — Bech32/Bech32m/Base58Check and BIP-32/84 watch-only key derivation
- `qrcode-generator@2.0.4` (`MIT`) — local zero-network SVG QR rendering
- `esbuild@0.28.2` (`MIT`, build-time devDependency only) and `ws@8.18.3` (`MIT`, local test relay devDependency only)

Zero code was copied from GPL-3.0 Nostr marketplace implementations (`shopstr-eng/shopstr`, `PlebeianApp/market`); their NIP-99 tag formats were inspected strictly for protocol interoperability.

## Data • 2026-12-24

`app/public/towns.txt` is made from [GeoNames](https://www.geonames.org) through `all-the-cities@3.1.0`, licensed CC BY 4.0. The area field credits GeoNames. `app/test/phones/clip.mp4` is a synthetic test pattern made with ffmpeg; the place written in it is made up.

Sol app (`sol/`, December 25, 2026): `github.com/apv022/sol` SDK v0.3.34 (APV's own), `github.com/btcsuite/btcd/btcec/v2` v2.5.1 (ISC), `github.com/coder/websocket` v1.8.17 (ISC), pinned in `sol/go.sum`. The settings rows, switch, segmented control and status dot in `app/public/style.css` are taken from APV's `apv022/ui-kit` 1.1 at 2571d56 (their own work, no licence file there).
