#!/bin/sh
# Full isolated suite. Run in a clean checkout. No networked money.
set -eu
cd "$(dirname "$0")/.."
: "${FM_BITCOIN_BIN:?set FM_BITCOIN_BIN to the Bitcoin Core bin directory}"
: "${FM_MONERO_BIN:?set FM_MONERO_BIN to the Monero CLI directory}"
: "${FM_SOL_BIN:?set FM_SOL_BIN to the absolute path of the Sol binary}"
for exe in "$FM_BITCOIN_BIN/bitcoind" "$FM_BITCOIN_BIN/bitcoin-cli" "$FM_MONERO_BIN/monerod" "$FM_MONERO_BIN/monero-wallet-rpc" "$FM_SOL_BIN"; do
  test -x "$exe" || { echo "Missing executable $exe" >&2; exit 1; }
done
if test -d demo; then
  echo 'Use a fresh checkout so existing demo data stays intact.' >&2
  exit 1
fi
test -z "$(gofmt -l cmd internal web e2e/*.go)"
go vet ./...
(cd e2e/ui && npm ci --ignore-scripts --no-audit)
sh scripts/build.sh
export FM_DEMO_UNPAIRED=1
sh scripts/demo.sh &
demo=$!
stop_demo(){ kill "$demo" 2>/dev/null || true; wait "$demo" 2>/dev/null || true; }
trap stop_demo EXIT
for port in 7420 7430 7422 7432; do
  curl --fail --silent --output /dev/null --retry 12 --retry-delay 1 --retry-connrefused "http://127.0.0.1:$port/"
done
(cd e2e/ui && npm run smoke)
stop_demo
trap - EXIT
FM_BROWSER=1 go test -timeout=15m -count=1 -race -v ./...
