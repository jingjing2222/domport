#!/usr/bin/env bash
# Run the very same test functions in native ARM64 binaries. No JS host shim.
set -euo pipefail
cd "$(dirname "$0")/../.."
: "${DOMPORT_SIMULATOR:?Set a booted iOS simulator UDID}"
: "${ANDROID_SERIAL:?Set a running ARM64 Android emulator serial}"
case "$ANDROID_SERIAL" in emulator-*) ;; *) echo 'Expected an emulator' >&2; exit 2;; esac
work=$(mktemp -d "${TMPDIR:-/tmp}/domport-isolation.XXXXXXXX")
remote="/data/local/tmp/$(basename "$work")"
cleanup() {
  adb -s "$ANDROID_SERIAL" shell rm -rf "$remote"
  rm -rf "$work"
}
trap cleanup EXIT
cargo build --locked -p domport-runtime --example isolation-probe \
  --target aarch64-apple-ios-sim --target aarch64-linux-android
out=$(cd "${CARGO_TARGET_DIR:-target}" && pwd)
xcrun simctl list devices | awk -v id="$DOMPORT_SIMULATOR" '/^-- / { runtime=$0 } index($0,id) {print runtime,$0}'
xcrun simctl spawn "$DOMPORT_SIMULATOR" "$out/aarch64-apple-ios-sim/debug/examples/isolation-probe" | tee "$work/ios"
adb -s "$ANDROID_SERIAL" shell getprop ro.build.fingerprint
adb -s "$ANDROID_SERIAL" shell mkdir "$remote"
adb -s "$ANDROID_SERIAL" push "$out/aarch64-linux-android/debug/examples/isolation-probe" "$remote/"
adb -s "$ANDROID_SERIAL" shell chmod 700 "$remote/isolation-probe"
adb -s "$ANDROID_SERIAL" shell "$remote/isolation-probe" | tee "$work/android"
for os in ios android; do
  printf "$os %s\n" admission ordinary realm lifetime partitions limits frames dom_limits > "$work/expected"
  diff -u "$work/expected" "$work/$os"
done
