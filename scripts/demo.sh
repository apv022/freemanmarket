#!/bin/sh
# Starts two local demo peers, Alice and Bob, connected to each other.
#   Alice: http://127.0.0.1:7420   Bob: http://127.0.0.1:7430
# Data lives in demo/alice and demo/bob, so listings and messages survive a restart.
# Ctrl-C stops both. Delete the demo folder to start over.
set -eu
cd "$(dirname "$0")/.."
BIN=dist/freemanmarket
[ -x "$BIN" ] || sh scripts/build.sh
mkdir -p demo
"$BIN" -data demo/alice -shop 127.0.0.1:7422 -name Alice -ui 127.0.0.1:7420 -p2p 127.0.0.1:7421 > demo/alice.log 2>&1 &
ALICE=$!
trap 'kill $ALICE $BOB 2>/dev/null; wait 2>/dev/null; echo; echo "demo peers stopped"' INT TERM EXIT
BOB=""
i=0
while ! grep -q "invite:" demo/alice.log 2>/dev/null; do
	i=$((i + 1)); [ $i -lt 50 ] || { cat demo/alice.log; exit 1; }
	sleep 0.2
done
INVITE=$(sed -n 's/^ *invite: *//p' demo/alice.log)
set -- "$BIN" -data demo/bob -shop 127.0.0.1:7432 -name Bob -ui 127.0.0.1:7430 -p2p 127.0.0.1:7431
[ "${FM_DEMO_UNPAIRED:-0}" = 1 ] || set -- "$@" -connect "$INVITE"
"$@" > demo/bob.log 2>&1 &
BOB=$!
sleep 1
echo "Freeman Market demo (test networks only, no real payments)"
echo "  Alice: http://127.0.0.1:7420"
echo "  Bob:   http://127.0.0.1:7430"
echo "  Guest shops: http://127.0.0.1:7422 and http://127.0.0.1:7432"
echo "  logs:  demo/alice.log demo/bob.log"
echo "Ctrl-C to stop."
wait
