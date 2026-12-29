#!/usr/bin/env bash
# Installs a package marked as 1.0.0 and lets it update itself to the real one, then to one that cannot start.
# Usage: self-update-lab.sh <linux-x64|macos-arm64|...> <package.tar.gz|package.zip>
set -euo pipefail
TARGET="$1"
PACKAGE="$2"
LAB="$(mktemp -d)"
export HOME="$LAB/home" PORT="${PORT:-3198}"
unset XDG_STATE_HOME
INSTALLED="$LAB/apps/NotflixServer-$TARGET"
case "$TARGET" in
  macos-*)
    STATE="$HOME/Library/Application Support/NotflixServer"
    ENGINE="$INSTALLED/Notflix Server.app/Contents/Resources/engine/notflix-engine.mjs"
    START="$INSTALLED/Notflix Server.app/Contents/MacOS/NotflixServer"
    unpack() { ditto -x -k "$1" "$2"; }
    pack() { ditto -c -k --sequesterRsrc --keepParent "$1" "$2"; }
    ;;
  *)
    STATE="$HOME/.local/state/notflix-server"
    ENGINE="$INSTALLED/engine/notflix-engine.mjs"
    START="$INSTALLED/notflix-server.sh"
    unpack() { tar -xzf "$1" -C "$2"; }
    pack() { tar -czf "$2" -C "$(dirname "$1")" "$(basename "$1")"; }
    ;;
esac
FILE="Notflix-Server-$TARGET.${PACKAGE#*"$TARGET".}"
NODE="$(dirname "$ENGINE")/../bin/node"

health() { curl -fsS --max-time 2 "http://127.0.0.1:$PORT/api/health" 2>/dev/null || true; }
fail() { echo "FAILED: $1"; health; cat "$STATE/notflix-server.log" 2>/dev/null || true; exit 1; }
wait_for() {
  for _ in $(seq 1 120); do
    if grep -q "$1" <<<"$(health)"; then return 0; fi
    sleep 0.5
  done
  fail "no $1"
}
set_version() { sed "s/SERVER_VERSION = \"[0-9.]*\"/SERVER_VERSION = \"$2\"/" "$1" > "$1.tmp" && mv "$1.tmp" "$1"; }
stage() {
  mkdir -p "$STATE/update"
  cp "$1" "$STATE/update/$FILE"
  "$NODE" -e 'const [d,f,v]=process.argv.slice(1),fs=require("fs");fs.writeFileSync(d+"/update.json",JSON.stringify({version:v,file:f,sha256:require("crypto").createHash("sha256").update(fs.readFileSync(d+"/"+f)).digest("hex")}))' "$STATE/update" "$FILE" "$2"
}
stop() { kill "$(cat "$STATE/notflix-server.pid")" 2>/dev/null || true; sleep 2; }
trap 'stop; rm -rf "$LAB"' EXIT

mkdir -p "$LAB/apps" "$HOME"
unpack "$PACKAGE" "$LAB/apps"
REAL="$(sed -n 's/.*SERVER_VERSION = "\([0-9.]*\)".*/\1/p' "$ENGINE" | head -n 1)"
[ -n "$REAL" ] || fail "no version in the package"
echo mine > "$INSTALLED/mine.txt"

set_version "$ENGINE" 1.0.0
stage "$PACKAGE" "$REAL"
"$START"
wait_for "\"version\":\"$REAL\""
grep -q "\"pid\":$(cat "$STATE/notflix-server.pid")[,}]" <<<"$(health)" || fail "the process id changed"
[ "$(cat "$INSTALLED/mine.txt")" = mine ] || fail "a file of the user is gone"
[ -z "$(find "$LAB/apps" -name '.notflix-update-*')" ] || fail "leftovers"
echo "Updated 1.0.0 -> $REAL in the same process"
stop

mkdir "$LAB/broken"
unpack "$PACKAGE" "$LAB/broken"
echo 'process.exit(1)' > "$LAB/broken${ENGINE#"$LAB/apps"}"
pack "$LAB/broken/NotflixServer-$TARGET" "$LAB/broken.pkg"
stage "$LAB/broken.pkg" 99.0.0
"$START"
wait_for '"updateBlocked":true'
grep -q "\"version\":\"$REAL\"" <<<"$(health)" || fail "the working version was replaced"
echo "A version that does not start is left out; $REAL keeps working"
