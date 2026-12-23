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

Keep Alice's demo running. In a second terminal on an isolated test machine use a verified Core installation. Use an empty temporary directory as below. Keep this terminal open. No external network, existing wallet or credentials are needed.

```sh
umask 077
practice=$(mktemp -d)
core="$FM_BITCOIN_BIN"
"$core/bitcoind" -regtest -datadir="$practice" -rpcport=19463 -listen=0 -fallbackfee=0.0002 -daemonwait
practice_cli() {
  "$core/bitcoin-cli" -regtest -datadir="$practice" -rpcport=19463 "$@"
}
practice_cli createwallet shop
practice_cli createwallet buyer
receive=$(practice_cli -rpcwallet=shop getnewaddress)
mine=$(practice_cli -rpcwallet=buyer getnewaddress)
practice_cli generatetoaddress 101 "$mine" >/dev/null
printf 'Practice receiving address %s\nPractice cookie file %s/regtest/.cookie\n' "$receive" "$practice"
```

In [Alice's Payments](http://127.0.0.1:7420/#/payments), enable Bitcoin, choose regtest, paste the printed receiving address, choose 3 confirmations and bitcoind, set the RPC URL to `http://127.0.0.1:19463/wallet/shop` and paste the printed cookie **file path**. Save. This disposable cookie has wide privileges. The app only calls listtransactions, but software with access to it could do more. Never use this setup on a shared machine or with real funds.

After buyer inspection or sharing a fictional address, refresh the owner order and request 0.25 test BTC. Verify the guest page shows exactly the printed practice destination and agreed amount. For this disposable practice only, send from the separate test buyer and mine confirmations.

```sh
practice_cli -rpcwallet=buyer sendtoaddress "$receive" 0.25
practice_cli generatetoaddress 3 "$mine" >/dev/null
```

The guest can mark **I sent it**. The owner refreshes and selects **Check wallet**, then reports handoff or supplies a tracking reference. Refresh the guest, acknowledge receipt and leave feedback. The seller can recheck before handing over. Do not act on a screenshot. Never send a second time on timeout. For another order generate a **new** practice receiving address and update Payments. After the rehearsal, stop the demo and stop the practice daemon.

```sh
practice_cli stop
```

Keep demo data disposable. Remove saved practice wallet settings before any change of environment.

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
