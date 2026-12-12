#!/usr/bin/env bash
# The HTTPS endpoint runs on the build host. Forward just its two ephemeral
# ports and retire both forwards and the app-private probe at exit.
set -euo pipefail
cd "$(dirname "$0")/../.."
: "${DOMPORT_SIMULATOR:?Set a running iOS simulator UDID}"
: "${ANDROID_SERIAL:?Set a running Android emulator serial}"
case "$ANDROID_SERIAL" in emulator-*) ;; *) echo 'Expected a test emulator' >&2; exit 2;; esac
cargo build --locked -p domport-runtime --example data-probe \
  --target aarch64-apple-ios-sim --target aarch64-linux-android
out=$(cd "${CARGO_TARGET_DIR:-target}" && pwd)
work=$(mktemp -d "${TMPDIR:-/tmp}/domport-data.XXXXXXXX")
remote="/data/local/tmp/$(basename "$work")"
ports=()
device() { adb -s "$ANDROID_SERIAL" "$@"; }
cleanup() {
  for port in "${ports[@]:-}"; do
    [[ -z "$port" ]] || device reverse --remove "tcp:$port" || true
  done
  device shell rm -rf "$remote" || true
  rm -rf "$work"
}
trap cleanup EXIT
xcrun simctl list devices | awk -v id="$DOMPORT_SIMULATOR" '/^-- / { runtime=$0 } index($0,id) {print runtime,$0}'
device shell getprop ro.build.fingerprint
device shell mkdir "$remote"
device push "$out/aarch64-linux-android/debug/examples/data-probe" "$remote/"
device shell chmod 700 "$remote/data-probe"
for os in ios android; do
  mkfifo "$work/$os.stop"
  node tests/data/fixture.mjs <"$work/$os.stop" >"$work/$os.json" &
  server=$!
  exec 7>"$work/$os.stop"
  for _ in {1..100}; do
    if [[ -s "$work/$os.json" ]]; then break; fi
    kill -0 "$server"
    sleep 0.1
  done
  if [[ "$os" == ios ]]; then
    xcrun simctl spawn "$DOMPORT_SIMULATOR" "$out/aarch64-apple-ios-sim/debug/examples/data-probe" "$work/$os.json" | tee "$work/$os.log"
  else
    for key in first second; do
      port=$(node -p "new URL(require(process.argv[1])[process.argv[2]]).port" "$work/$os.json" "$key")
      device reverse --no-rebind "tcp:$port" "tcp:$port"
      ports+=("$port")
    done
    device push "$work/$os.json" "$remote/input.json"
    device shell "$remote/data-probe" "$remote/input.json" | tee "$work/$os.log"
  fi
  echo close >&7
  exec 7>&-
  wait "$server"
  grep -q "generation cancellation on $os" "$work/$os.log"
done
