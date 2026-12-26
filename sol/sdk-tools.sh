#!/usr/bin/env bash
# Build only in a disposable CI checkout. No signing credentials required.
set -euo pipefail
dir=${RUNNER_TEMP:?}/sol
git clone -q https://github.com/apv022/sol "$dir"
git -C "$dir" checkout -q b43c3b95e4664198ef3bd154842953b7fa28aba3
mkdir "$dir/cmd/bridgecheck"
cp sol/bridge.go.txt "$dir/cmd/bridgecheck/main.go"
cd "$dir"
export GOWORK=off
go build -o "$RUNNER_TEMP/solbin" ./cmd/sol
go build -o "$RUNNER_TEMP/solbin-publish" ./cmd/solpublish
go build -o "$RUNNER_TEMP/solbin-bridge-check" ./cmd/bridgecheck
