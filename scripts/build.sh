#!/bin/sh
# Builds one static Linux binary at dist/freemanmarket (amd64 by default; set GOARCH=arm64 for ARM).
set -eu
cd "$(dirname "$0")/.."
mkdir -p dist
CGO_ENABLED=0 GOOS=linux GOARCH="${GOARCH:-amd64}" go build -trimpath -ldflags "-s -w" -o dist/freemanmarket ./cmd/freemanmarket
CGO_ENABLED=0 GOOS=linux GOARCH="${GOARCH:-amd64}" go build -trimpath -ldflags "-s -w" -o dist/receipts ./cmd/receipts
echo "built dist/freemanmarket ($(dist/freemanmarket -version))"
