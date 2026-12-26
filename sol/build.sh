#!/usr/bin/env bash
# Build Freeman Market as a Sol app: sol/build.sh VERSION [os/arch ...]
# Leaves build/freemanmarket-OS-ARCH/ (a folder Sol installs) and the same as a .tar.gz.
set -euo pipefail
cd "$(dirname "$0")/.."
version=${1:?usage: sol/build.sh VERSION [os/arch ...]}
[[ $version =~ ^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$ ]] || { echo "VERSION must look like 1.2.3" >&2; exit 1; }
shift
targets=("$@")
[[ ${#targets[@]} -gt 0 ]] || targets=("$(go env GOOS)/$(go env GOARCH)")
[[ -f app/dist/index.html ]] || { echo "Build the app first: (cd app && npm ci && npm run build)" >&2; exit 1; }
find sol/web -mindepth 1 ! -name .keep -delete
cp -r app/dist/. sol/web/
mkdir -p build
for t in "${targets[@]}"; do
  os=${t%/*} arch=${t#*/}
  out=build/freemanmarket-$os-$arch
  mkdir -p "$out"
  (cd sol && CGO_ENABLED=0 GOOS=$os GOARCH=$arch GOWORK=off go build -buildvcs=false -trimpath -ldflags "-s -w -X main.Version=$version" -o "../$out/freemanmarket" .)
  sed "s/^  \"version\": \"[^\"]*\"/  \"version\": \"$version\"/" sol/app.json > "$out/app.json"
  if [[ -n ${FREEMAN_PUBLISHER:-} ]]; then
    [[ $FREEMAN_PUBLISHER =~ ^[a-z2-7]{52}$ ]]
    python3 - "$out/app.json" "$FREEMAN_PUBLISHER" <<'PYTHON'
import json, sys
path=sys.argv[1]
m=json.load(open(path))
m['updates']=dict(method='sol-channel',format='sol-app',publisher=sys.argv[2])
with open(path,'w') as f:
    json.dump(m,f,indent=2)
    f.write('\n')
PYTHON
  fi
  cp app/assets/icon-512.png "$out/icon.png"
  # The same input gives the same archive, whoever builds it.
  if [[ -n ${FREEMAN_PUBLISHER:-} ]]; then
    "${SOLPUBLISH:?use Sol v0.3.39 solpublish}" pack --dir "$out" --out "$out.tar"
  else
    tar --sort=name --owner=0 --group=0 --numeric-owner --mtime='2026-01-01 00:00Z' -cf - -C "$out" app.json freemanmarket icon.png | gzip -n -9 > "$out.tar.gz"
  fi
done
ls -l build/*.tar*
