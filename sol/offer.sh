#!/usr/bin/env bash
# Publisher for a followed Sol channel. The pin comes from independent review.
set -euo pipefail
sol=$1 key=$2 version=$3 dir=$4
pin=${FREEMAN_PUBLISHER:?missing independently approved channel fingerprint}
[[ $pin =~ ^[a-z2-7]{52}$ && $version =~ ^0\.1\.([1-9][0-9]*)$ ]]
[[ ! -e $dir/sol-channel.bin && ! -L $dir/sol-channel.bin ]]
if [[ $key == --offline ]]; then
  printf '%s' "${PUBLIC_RECORD:?public record required}" | base64 --decode > "$dir/sol-channel.bin"
  [[ -s $dir/sol-channel.bin && $(wc -c <"$dir/sol-channel.bin") -le 40960 ]]
fi
base="https://github.com/apv022/freemanmarket/releases/download/v$version"
args=()
for t in linux-amd64 linux-arm64 darwin-amd64 darwin-arm64; do
  file="freemanmarket-$t.tar"
  tar xOf "$dir/$file" app.json | python3 -c '
import json, sys
m=json.load(open("sol/app.json"))
m.update(version=sys.argv[1], updates=dict(method="sol-channel",format="sol-app",publisher=sys.argv[2]))
if json.load(sys.stdin)!=m: sys.exit("unexpected release manifest")' "$version" "$pin"
  args+=(--artifact "$t=$dir/$file" --mirror "$t=$base/$file")
done
if [[ $version == 0.1.2 ]]; then
  # The direct 0.1.1 had no signed record. Require a separate, exact review of this bridge.
  [[ ${REVIEWED_BRIDGE:-} == "$(git rev-parse HEAD)" ]]
  git diff --exit-code 21a144010cfc04d63b13c48043fdd006d4fe2d63 HEAD -- app sol/host sol/main.go sol/app.json
  if [[ $key != --offline ]]; then
    "$sol" channel publish --key "$key" --app freemanmarket --version "$version" --notes 'Sol-No-Data-Change-From: 0.1.1' "${args[@]}" --out "$dir/sol-channel.bin"
  fi
  "$sol-bridge-check" "$pin" "$dir"
else
  patch=${version##*.}; previous="0.1.$((patch-1))"
  [[ $previous != 0.1.1 && -s ${PREVIOUS_RECORD:?previous signed record required} ]]
  args+=(--app freemanmarket --version "$version" --publisher "$pin" --previous "$PREVIOUS_RECORD")
  # No implicit schema compatibility claim. Only reviewed builds may opt in.
  if [[ ${REVIEWED_COMPATIBILITY:-} == "$(git rev-parse HEAD)" ]]; then
    args+=(--no-data-change-from "$previous")
  fi
  if [[ $key != --offline ]]; then
    "$sol-publish" sign "${args[@]}" --key "$key" --out "$dir/sol-channel.bin"
  fi
  "$sol-publish" verify "${args[@]}" --record "$dir/sol-channel.bin"
fi
