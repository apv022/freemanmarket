#!/usr/bin/env bash
# Only public artifacts and signed record. No signing credentials or real nodes.
set -euo pipefail
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
export SOL_ADOPT_CLI="${RUNNER_TEMP:?}/solbin"
export FM_OLD="$tmp/direct.tar.gz" FM_NEW="$PWD/build" FM_PAIRED=''
"$SOL_ADOPT_CLI-bridge-check" "${FREEMAN_PUBLISHER:?}" "$FM_NEW"
curl --proto '=https' --proto-redir '=https' -fsSL -o "$FM_OLD" https://github.com/apv022/freemanmarket/releases/download/v0.1.1/freemanmarket-linux-amd64.tar.gz
echo "cb8b3674e17d29188b26d7582c304feeac52600e46fb9e01901b632a0df7cd99  $FM_OLD" | sha256sum -c
printf '{"Replace":{"%s/internal/e2e/rollout_test.go":"%s/sol/testdata/rollout_test.go.txt"}}\n' "$RUNNER_TEMP/sol" "$PWD" >"$tmp/overlay.json"
cd "$RUNNER_TEMP/sol"
go test -race -overlay="$tmp/overlay.json" -count=1 -v -run '^TestFreeman$' ./internal/e2e | tee "$tmp/rehearsal"
grep -q '^--- PASS: TestFreeman ' "$tmp/rehearsal"
