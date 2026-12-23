#!/bin/sh
# Single order. An offline regtest with two disposable wallets and a watch-only import.
set -eu
umask 077
cd "$(dirname "$0")/.."
core=${FM_BITCOIN_BIN:?set FM_BITCOIN_BIN to the Core 29.0 bin directory}
test -x dist/receipts || { echo 'Run sh scripts/build.sh first.' >&2; exit 1; }
practice=$(mktemp -d)
port=19463
practice_cli() {
  "$core/bitcoin-cli" -regtest -datadir="$practice" -rpcport="$port" "$@"
}
python3 "$core/../share/rpcauth/rpcauth.py" -j receipts >"$practice/auth"
python3 - "$practice" <<'PY'
import sys, json, pathlib
directory = pathlib.Path(sys.argv[1])
user = json.loads((directory / 'auth').read_text())
(directory / 'reader').write_text(user['password'])
(directory / 'bitcoin.conf').write_text('rpcauth='+user['rpcauth']+'\nrpcwhitelistdefault=0\nrpcwhitelist=receipts:getblockchaininfo,getaddressinfo,getwalletinfo,listtransactions\n')
PY
"$core/bitcoind" -regtest -datadir="$practice" -rpcport="$port" -listen=0 -connect=0 -dnsseed=0 -fallbackfee=0.0002 -daemonwait
cleanup(){
  if test -n "${reader:-}"; then kill "$reader" 2>/dev/null || true; wait "$reader" 2>/dev/null || true; fi
  practice_cli stop >/dev/null || true
}
trap cleanup EXIT
trap 'exit 1' INT TERM
practice_cli createwallet shop >/dev/null
practice_cli createwallet buyer >/dev/null
practice_cli createwallet watch true true >/dev/null
receive=$(practice_cli -rpcwallet=shop getnewaddress)
descriptor=$(practice_cli getdescriptorinfo "addr($receive)" | python3 -c 'import json,sys; print(json.load(sys.stdin)["descriptor"])')
practice_cli -rpcwallet=watch importdescriptors "[{\"desc\":\"$descriptor\",\"timestamp\":0}]" | python3 -c 'import json,sys; assert json.load(sys.stdin)[0]["success"]'
mine=$(practice_cli -rpcwallet=buyer getnewaddress)
practice_cli generatetoaddress 101 "$mine" >/dev/null
socket="$practice/shop.fm-receipts.sock"
./dist/receipts -currency btc -port "$port" -address "$receive" -password-file "$practice/reader" -socket "$socket" &
reader=$!
curl -fsS --retry 5 --retry-connrefused --unix-socket "$socket" http://localhost/receipts >/dev/null
printf 'Test only. Use one order. Private temporary directory %s\nReceiving address %s\nPrivate receipt socket %s\n' "$practice" "$receive" "$socket"
echo 'After checking the practice quote for 0.25 BTC, type pay to send on this isolated chain. Anything else stops.'
read -r next
test "$next" = pay || exit 0
practice_cli -rpcwallet=buyer sendtoaddress "$receive" 0.25 >/dev/null
practice_cli generatetoaddress 3 "$mine" >/dev/null
echo 'Use Check wallet and finish handoff. Press Enter when done to stop this rehearsal.'
read -r next
