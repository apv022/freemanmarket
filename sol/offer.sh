#!/usr/bin/env bash
# Sign the update offer Sol reads (sol-channel.bin) for a finished release folder. Sol's updater installs only offers
# signed with the publisher key it trusts for freemanmarket.
#   sol/offer.sh SOLBIN KEYFILE VERSION DIR
set -euo pipefail
sol=$1 key=$2 version=$3 dir=$4
[[ $version =~ ^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$ ]]
base="https://github.com/apv022/freemanmarket/releases/download/v$version"
args=(--artifact "checksums=$dir/SHA256SUMS" --mirror "checksums=$base/SHA256SUMS")
for t in linux-amd64 linux-arm64 darwin-amd64 darwin-arm64; do
  tar xOzf "$dir/freemanmarket-$t.tar.gz" app.json | python3 -c 'import sys, json; m = json.load(sys.stdin); assert m["id"] == "freemanmarket" and m["version"] == sys.argv[1], m' "$version"
  args+=(--artifact "$t=$dir/freemanmarket-$t.tar.gz" --mirror "$t=$base/freemanmarket-$t.tar.gz")
done
"$sol" channel publish --key "$key" --app freemanmarket --version "$version" "${args[@]}" --out "$dir/sol-channel.bin" >/dev/null
test -s "$dir/sol-channel.bin"
