# Local rehearsal • no real value

## Automated browser, Sol and wallet run

Tested on Linux amd64 using Go 1.27.5, Node 24, pinned Puppeteer 23.11.1 and bundled Chromium 131.0.1. Use [Bitcoin Core 29.0](https://bitcoincore.org/bin/bitcoin-core-29.0/) and [Monero CLI 0.18.5.5](https://www.getmonero.org/downloads/) from verified distributions. The selected archives were compared to the publishers' SHA-256 lists. Verify signing keys and signatures independently before trusting toolchains. Do not run the test browser against untrusted websites. No app server reaches a public coin network.

From the root of a fresh Freeman checkout, with the above binaries extracted alongside it, and the Sol reference checked out alongside it at e80b2bff1ffb80618468fed7abb5b90b52260434, run

```sh
tools=$(mktemp -d)
(cd ../sol && go build -mod=readonly -o "$tools/sol" ./cmd/sol)
export FM_SOL_BIN="$tools/sol"
export FM_BITCOIN_BIN="$(cd ../bitcoin-29.0/bin && pwd)"
export FM_MONERO_BIN="$(cd ../monero-x86_64-linux-gnu-v0.18.5.5 && pwd)"
sh scripts/check.sh
```

The suite requires available demo ports 7420–7422 and 7430–7432, npm registry access for test dependencies, and no pre-existing demo directory. It runs vet, a fresh build, unpaired click-through, race tests, independent boards, local Sol external registration, real isolated coin daemons, receipt reconciliation and six guest checkout combinations. The browser does not control money. A separate fixture uses the coins' test wallet APIs to pay and mine, then restarts the seller. See e2e/ui/shots for interface checks. Avoid publishing diagnostic material with any private information.

To repeat one complete guest journey from this prepared checkout run

```sh
FM_BROWSER=1 go test -count=1 -run '^TestShopBrowser$/^btc$/^pickup$' -v ./e2e
```

Replace `btc` with `xmr` and `pickup` with `ship` or `import` for other cases. This uses isolated disposable addresses. The Monero reconciliation test replaces a seller wallet with an incoming-only wallet locally and reads transfers without providing a view key to Freeman. Regtest Monero addresses can look like real addresses. Never put practice addresses in a real wallet. The external wallet RPC used by the automated fixture has no authentication and belongs on an isolated test machine only.

## Manual Bitcoin practice

Keep Alice's demo running. From a second terminal in this repository on an isolated Linux test machine with Python 3 and curl, set FM_BITCOIN_BIN as above. Use Core's own rpcauth.py bundled alongside its bin directory.

```sh
sh scripts/practice-bitcoin.sh
```

This starts a fresh offline regtest miner on port 19463 and a dedicated receipt reader. Leave it running. In [Alice's Payments](http://127.0.0.1:7420/#/payments), enable Bitcoin, choose regtest and set 3 confirmations. Enter the printed receiving address, choose Local receipt reader and enter the printed socket path. Save. Never enter a wallet login. Each order needs a new address. Use one rehearsal at a time.

After inspection or fictional delivery details, request 0.25 test BTC. Compare the buyer's displayed amount and destination to the printed address. Type `pay` at the separate terminal for this disposable test only. The script uses the buyer wallet, mines three blocks and waits. Use **I sent it** and **Check wallet**, report handoff and have the buyer acknowledge receipt. Do not resend on timeout. Press Enter in the second terminal to stop. It leaves a private temporary directory with disposable wallet files. Keep it off shared machines.

### Reader permissions

The seller runs `dist/receipts`. Only the practice wallet and observer have RPC access in the intended setup. Market sends an empty GET over a private Unix socket and receives the one address's incoming transactions, amounts and depths. No wallet login field, arbitrary RPC method, wallet path, passphrase or transfer request crosses that interface. Older RPC settings are discarded on open. Rotate any previously used credentials and protect previous backups.

Core imports a receiving descriptor with private keys disabled in watch. The named receipt user has four read methods. The test verifies denial of the unrelated listwallets method. The cookie stays with the fixture. For Monero the owner fixture restores a wallet with the address and private view key only, closes the original RPC, moves just the rebuilt wallet into an isolated directory and opens that wallet for reading. On 0.18.5.5, repeating the test with `--restricted-rpc` on this wallet returned error -7 for both refresh and get_transfers. It could not check pool and confirmed payments that way. The incoming-only RPC therefore uses the normal API. Neither the observer nor Market receives the view key from the fixture.

These process interfaces limit what ordinary Market requests can do. This rehearsal uses a single OS account and test-only loopback RPC. It does not sandbox a compromised local account, protect a wallet API exposed by its operator or attest that a manually selected Monero wallet lacks spending keys. An administrator could replace the reader or point it at a lying daemon. No shared machines, live money or external access.

## Sol test adapter

The automated Sol test uses an isolated temporary directory, local-only transport, synthetic package binding and temporary registration. It does not use your personal Sol account. For a manually prepared test registration, supply its full JSON reply as a private file (mode 0600) containing id, api and token. The registered app ID must be `freemanmarket` with feeds, people and inbox scopes. Never paste this file into a page or publish it. Stop the demo first, then run

```sh
./dist/freemanmarket -data ./demo/alice -shop 127.0.0.1:7422 -sol-connection "$HOME/private/freeman-connection.json"
```

Under **Community**, confirm the device and choose an available listing. Save to Sol sends that public revision to the owner's catalog feed and posts an inbox notice. It does not mirror order history. Revoke via Sol's connected-app settings. Run an independent copy of the shop on a seller-owned always-on machine only with the appropriate backup and single-writer discipline. Sol's public service administrator would target the dedicated guest port, never the owner app. This is an integration boundary, not a deployment instruction. Testing with live Tor, real phones or public participants has not been approved here.

## What the signing experiment establishes

TestRegtestQuorum is separate from the product. Core creates three disposable wallets and a 2-of-3 output, then tests a normal spend without a mediator and one mediated outcome for each party. A single signer cannot finish. The test abruptly stops the isolated Core process after address setup, funding, transaction assembly, first signature, second signature and broadcast. It flushes chainstate first with gettxoutsetinfo, checks restored chain height and reopens wallets. It saves the partially signed file separately, restores a signer wallet from backup and resubmits the same signed transaction only if absent from the restarted test mempool. An initial experiment without the chainstate flush lost newly generated regtest blocks on abrupt termination. A single local miner has no peers to recover those blocks from. These results cover Core recovery at controlled boundaries, not loss of all machines, an audited escrow service, fund safety or a human decision process.

### Practice with three actual Sol daemons

Run `FM_BROWSER=1 go test -v -count=1 ./e2e -run '^TestAnchor$'` with the environment and browser dependencies above. The fixture creates two people, joins one companion, marks a device as Anchor with its own disposable Sol admin connection and registers the external app locally on each. Only test code touches admin credentials. The seller, companion, paired contact and two curators are separate Market processes. The browser follows the second curator while the first and companion are stopped. The fixture reconnects Sol on restart and exercises a queued reply while the Market host is down. Transport is actual clearnet loopback. No virtual phone OS, Tor circuit or internet routing is involved.

For isolated manual use, mark one owner device as Anchor in Sol. Open Orders → Device orders on it and copy the Anchor device ID. Restart the shop with the same data and connection file and add `-sol-orders "$anchor_id"`. Start the companion with its own new data directory, its own connection file, the same Anchor ID and no `-shop`. Open Device orders there. Ordinary Orders still manages local data. After restarting Sol, renew a stale registration before resuming. Removing the flag stops new synchronization but cannot erase old copies. Never share the order or request feeds. Every linked device can read the history and submit limited changes. Do not use real data.

The full suite also needs Python 3, tar, cp and full Git history. TestPilotRestore builds 0656c88 from a temporary archive, lists a desk using the pilot, takes an offline copy, opens the copy with this version, accepts and declines after inspection in Chromium, then opens another restored copy. TestShopBrowser/btc/return uses separate test wallets for payment and refund, verifies the return transfer in Core and checks both people's acknowledgments through the UI after restart. These external actions do not give Market refund authority.
