#!/usr/bin/env bash
# install.sh against a real Sol: a first install, an update that keeps the app's data, and refusing a swapped archive.
# GitHub is played by a stand-in curl that hands over local files, so nothing is published or downloaded.
#   SOL_BIN=/path/to/sol app/test/sol/install.sh
set -euo pipefail
cd "$(dirname "$0")/../../.."
root=$(mktemp -d); sol=$(realpath "$SOL_BIN"); me=$root/me
mkdir -p "$root/bin" "$me" "$root/release"
cleanup() { [[ -z ${pid:-} ]] || kill "$pid" 2>/dev/null || true; sleep 1; rm -rf "$root"; }
trap cleanup EXIT
printf '#!/bin/sh\nexec "%s" "$@" --dir "%s/sol"\n' "$sol" "$me" > "$root/bin/sol"
cat > "$root/bin/curl" <<'C'
#!/usr/bin/env bash
for a in "$@"; do url=$a; done
out=; while [[ $# -gt 0 ]]; do [[ $1 == --output ]] && out=$2; shift; done
if [[ $url == */releases/latest ]]; then printf 'https://github.com/apv022/freemanmarket/releases/tag/%s' "$(cat "$RELEASE/tag")"; exit 0; fi
[[ $url == "https://github.com/apv022/freemanmarket/releases/download/$(cat "$RELEASE/tag")/"* ]] || exit 22
cp "$RELEASE/${url##*/}" "$out"
C
chmod +x "$root/bin/"*
export RELEASE=$root/release HOME=$me PATH=$root/bin:$PATH SOL_NOTIFY=off
export GOCACHE=${GOCACHE:-/tmp/freeman-gocache} GOMODCACHE=${KEEP_GOMODCACHE:?set KEEP_GOMODCACHE to go env GOMODCACHE} GOFLAGS=-modcacherw
release() { sol/build.sh "$1" >/dev/null; cp build/freemanmarket-*.tar.gz "$RELEASE/"; (cd "$RELEASE" && sha256sum ./*.tar.gz | sed 's# \./# #' > SHA256SUMS); echo "v$1" > "$RELEASE/tag"; }
port=$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1])')
sol init --name Me --device Anchor --files "$me/drive" --ui "127.0.0.1:$port" --listen 127.0.0.1:0 --transport clearnet >/dev/null
sol run > "$root/log" 2>&1 & pid=$!
for _ in $(seq 40); do sol status --json >/dev/null 2>&1 && break; sleep 0.3; done
release 0.1.0; sh install.sh | grep 'v0.1.0 is in your Sol'
data=$(find "$me/sol" -type d -path '*data/freemanmarket' | head -1); [[ -n $data ]] || { echo 'the app has no data folder'; exit 1; }
echo keep > "$data/mine.txt"
release 0.1.1; sh install.sh | grep 'v0.1.1 is in your Sol'
[[ $(cat "$data/mine.txt") == keep ]] || { echo 'the update lost data'; exit 1; }
echo x >> "$RELEASE/$(cd "$RELEASE" && ls ./*.tar.gz | head -1)"
if sh install.sh 2> "$root/err"; then echo 'a swapped archive was installed'; exit 1; fi
grep 'does not match its checksum' "$root/err"
echo 'install and update work'
