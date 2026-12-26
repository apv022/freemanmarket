#!/usr/bin/env bash
# Run in a clean disposable CI checkout after the app and sdk-tools.sh.
set -euo pipefail
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
export SOL_ADOPT_CLI="$RUNNER_TEMP/solbin" SOLPUBLISH="$RUNNER_TEMP/solbin-publish"
export FM_OLD="$tmp/direct.tar.gz" FM_NEW="$tmp/bridge" FM_NEXT="$tmp/update"
mkdir "$FM_NEW" "$FM_NEXT"
curl --proto '=https' --proto-redir '=https' -fsSL -o "$FM_OLD" https://github.com/apv022/freemanmarket/releases/download/v0.1.1/freemanmarket-linux-amd64.tar.gz
echo "cb8b3674e17d29188b26d7582c304feeac52600e46fb9e01901b632a0df7cd99  $FM_OLD" | sha256sum -c
pin=$("$SOL_ADOPT_CLI" channel new review --out "$tmp/review.key" | awk '/^Channel review:/{print $3}')
export FREEMAN_PUBLISHER="$pin"
export REVIEWED_BRIDGE=$(git rev-parse HEAD) REVIEWED_COMPATIBILITY=$(git rev-parse HEAD)
export PREVIOUS_RECORD="$FM_NEW/sol-channel.bin"
for version in 0.1.2 0.1.3; do
  dir=$FM_NEW
  if [[ $version == 0.1.3 ]]; then dir=$FM_NEXT; fi
  sol/build.sh "$version" linux/amd64 linux/arm64 darwin/amd64 darwin/arm64
  mv build/freemanmarket-*.tar "$dir/"
  sol/offer.sh "$SOL_ADOPT_CLI" "$tmp/review.key" "$version" "$dir"
  # Rehearse both dispatch modes against the same signed bytes.
  public=$(base64 -w0 "$dir/sol-channel.bin")
  mv "$dir/sol-channel.bin" "$dir/original"
  if PUBLIC_RECORD="${public:4}" sol/offer.sh "$SOL_ADOPT_CLI" --offline "$version" "$dir" 2>/dev/null; then exit 1; fi
  rm -f "$dir/sol-channel.bin"
  PUBLIC_RECORD="$public" sol/offer.sh "$SOL_ADOPT_CLI" --offline "$version" "$dir"
  cmp "$dir/original" "$dir/sol-channel.bin"
done
other=$("$SOL_ADOPT_CLI" channel new other --out "$tmp/other.key" | awk '/^Channel other:/{print $3}')
if "$SOL_ADOPT_CLI-bridge-check" "$other" "$FM_NEW" 2>/dev/null; then exit 1; fi
printf '{"Replace":{"%s/internal/e2e/rollout_test.go":"%s/sol/testdata/rollout_test.go.txt"}}\n' "$RUNNER_TEMP/sol" "$PWD" > "$tmp/overlay.json"
cd "$RUNNER_TEMP/sol"
for mode in '' paired; do
  FM_PAIRED="$mode" go test -race -overlay="$tmp/overlay.json" -count=1 -v -run '^TestFreeman$' ./internal/e2e
done
