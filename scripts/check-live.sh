#!/bin/sh
# Compare a deployed copy with a local build, file by file. Usage: scripts/check-live.sh https://host[/folder]
set -eu
base=${1:?usage: check-live.sh https://host[/folder]}; base=${base%/}
here=$(cd "$(dirname "$0")/.." && pwd)
dist="$here/app/dist"
[ -f "$dist/BUILD_HASH.json" ] || { echo "Build first: cd app && npm run build"; exit 1; }
bad=0
for f in $(node -e 'for (const k of Object.keys(require(process.argv[1]).files)) console.log(k)' "$dist/BUILD_HASH.json"); do
  want=$(sha256sum "$dist/$f" | cut -d' ' -f1)
  got=$(curl -fsSL "$base/$f" | sha256sum | cut -d' ' -f1) || got=missing
  if [ "$want" = "$got" ]; then echo "ok    $f"; else echo "DIFF  $f"; bad=1; fi
done
[ $bad = 0 ] && echo "The site is exactly this build." || { echo "The site is NOT this build."; exit 1; }
