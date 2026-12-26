#!/bin/sh
# Put the latest Freeman Market into your own Sol, or update the one that is there. No GitHub account needed.
#   curl -fsSLO https://raw.githubusercontent.com/apv022/freemanmarket/master/install.sh && sh install.sh
# The archive is checked against the release's SHA256SUMS. That catches a damaged or swapped download, but it is not a
# signature: it trusts the GitHub release. Updates offered inside Sol are signed.
set -eu
umask 077
fail() { printf 'Freeman Market: %s\n' "$*" >&2; exit 1; }
for tool in curl tar awk grep sort; do command -v "$tool" >/dev/null 2>&1 || fail "$tool is required"; done
if command -v sha256sum >/dev/null 2>&1; then hash() { sha256sum "$1" | awk '{print $1}'; }
elif command -v shasum >/dev/null 2>&1; then hash() { shasum -a 256 "$1" | awk '{print $1}'; }
else fail 'sha256sum or shasum is required'; fi
sol=$(command -v sol || true)
if [ -z "$sol" ] && [ -x "$HOME/.local/bin/sol" ]; then sol=$HOME/.local/bin/sol; fi
[ -n "$sol" ] || fail 'install and start Sol first'
"$sol" apps --json >/dev/null || fail 'start Sol first, then run this again'
case "$(uname -s)" in Linux) os=linux;; Darwin) os=darwin;; *) fail 'Linux or macOS required';; esac
case "$(uname -m)" in x86_64|amd64) arch=amd64;; arm64|aarch64) arch=arm64;; *) fail 'unsupported processor';; esac

repo=apv022/freemanmarket
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
trap 'exit 1' HUP INT TERM
get() { curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https' "$@"; }
# GitHub sends releases/latest on to the newest stable release's page.
latest=$(get --head --output /dev/null --write-out '%{url_effective}' "https://github.com/$repo/releases/latest") || fail 'no release found'
tag=${latest##*/}
case "$tag" in
  v0.1.0|v0.1.1) ;;
  *) fail 'Use the verified channel in Sol 0.3.39+. For a direct installation, see docs/SOL.md before adopting it.';;
esac
printf '%s\n' "$tag" | grep -Eq '^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$' || fail 'no release found'
name="freemanmarket-$os-$arch.tar.gz"
get --output "$tmp/$name" "https://github.com/$repo/releases/download/$tag/$name"
get --output "$tmp/SHA256SUMS" "https://github.com/$repo/releases/download/$tag/SHA256SUMS"
want=$(awk -v n="$name" '$2 == n || $2 == "*" n {print $1}' "$tmp/SHA256SUMS")
printf '%s\n' "$want" | grep -Eq '^[0-9a-f]{64}$' || fail "SHA256SUMS has no checksum for $name"
[ "$(hash "$tmp/$name")" = "$want" ] || fail 'the download does not match its checksum; try again'
[ "$(tar -tzf "$tmp/$name" | sort)" = "$(printf 'app.json\nfreemanmarket\nicon.png\n')" ] || fail 'unexpected files in the archive'
mkdir "$tmp/bundle"
tar -xzf "$tmp/$name" -C "$tmp/bundle"
for item in app.json freemanmarket icon.png; do [ -f "$tmp/bundle/$item" ] && [ ! -L "$tmp/bundle/$item" ] || fail 'not a valid bundle'; done
[ "$("$tmp/bundle/freemanmarket" version)" = "${tag#v}" ] || fail 'the program is not the version its release says'
"$sol" app install "$tmp/bundle"
tries=0
while ! "$sol" apps | awk -v v="${tag#v}" '$1=="freemanmarket" && $2==v && $3=="true" && $4 ~ /^https?:\/\// {ok=1} END{exit !ok}'; do
  tries=$((tries+1))
  [ "$tries" -lt 15 ] || fail 'Sol installed it but does not say it is running'
  sleep 1
done
printf 'Freeman Market %s is in your Sol. Open it from the Sol home page, on this computer or on your phone.\n' "$tag"
