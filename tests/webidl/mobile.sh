#!/usr/bin/env bash
# Run the very same test functions in native ARM64 binaries. No JS host shim.
set -euo pipefail
cd "$(dirname "$0")/../.."
: "${DOMPORT_SIMULATOR:?Set a booted iOS simulator UDID}"
: "${ANDROID_SERIAL:?Set a running ARM64 Android emulator serial}"
case "$ANDROID_SERIAL" in emulator-*) ;; *) echo 'Expected an emulator' >&2; exit 2;; esac
work=$(mktemp -d "${TMPDIR:-/tmp}/domport-webidl.XXXXXXXX")
remote="/data/local/tmp/$(basename "$work")"
cleanup() {
  adb -s "$ANDROID_SERIAL" shell rm -rf "$remote"
  rm -rf "$work"
}
trap cleanup EXIT
node tests/webidl/consumers.mjs "$work/bundles"
cargo build --locked -p domport-runtime --example webidl-probe \
  --target aarch64-apple-ios-sim --target aarch64-linux-android
out=$(cd "${CARGO_TARGET_DIR:-target}" && pwd)
xcrun simctl list devices | awk -v id="$DOMPORT_SIMULATOR" '/^-- / { runtime=$0 } index($0,id) {print runtime,$0}'
xcrun simctl spawn "$DOMPORT_SIMULATOR" "$out/aarch64-apple-ios-sim/debug/examples/webidl-probe" "$work/bundles" | tee "$work/ios"
adb -s "$ANDROID_SERIAL" shell getprop ro.build.fingerprint
adb -s "$ANDROID_SERIAL" shell mkdir "$remote"
adb -s "$ANDROID_SERIAL" push "$work/bundles" "$out/aarch64-linux-android/debug/examples/webidl-probe" "$remote/"
adb -s "$ANDROID_SERIAL" shell chmod 700 "$remote/webidl-probe"
adb -s "$ANDROID_SERIAL" shell "$remote/webidl-probe" "$remote/bundles" | tee "$work/android"
for os in ios android; do
  printf "$os %s\n" bindings events mutations streaming scheduling modules workers framework 'react mount' 'react hydrate' 'vue mount' 'vue hydrate' > "$work/expected"
  diff -u "$work/expected" "$work/$os"
done
