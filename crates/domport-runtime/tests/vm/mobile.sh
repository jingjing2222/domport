#!/usr/bin/env bash
# Run the same real QuickJS binary probe on a dedicated simulator and emulator.
# This tests DocumentPort against a double. It does not exercise UI rendering.
set -euo pipefail
cd "$(dirname "$0")/../../../.."
: "${DOMPORT_SIMULATOR:?Pass an isolated booted iOS simulator UDID}"
: "${ANDROID_SERIAL:?Pass an isolated running emulator serial}"
case "$ANDROID_SERIAL" in emulator-*) ;; *) echo "Expected an emulator" >&2; exit 2;; esac
cargo build --locked -p domport-runtime --example vm-probe \
  --target aarch64-apple-ios --target aarch64-apple-ios-sim --target aarch64-linux-android
out=${CARGO_TARGET_DIR:-target}
for target in aarch64-apple-ios aarch64-apple-ios-sim aarch64-linux-android; do
  file "$out/$target/debug/examples/vm-probe"
  shasum -a 256 "$out/$target/debug/examples/vm-probe"
done
shasum -a 256 contracts/fixtures/render.js
xcrun simctl spawn "$DOMPORT_SIMULATOR" "$(cd "$out" && pwd)/aarch64-apple-ios-sim/debug/examples/vm-probe"
adb -s "$ANDROID_SERIAL" shell getprop ro.build.fingerprint
tmp="/data/local/tmp/domport-vm-probe-$$"
trap 'adb -s "$ANDROID_SERIAL" shell rm -f "$tmp"' EXIT
adb -s "$ANDROID_SERIAL" push "$out/aarch64-linux-android/debug/examples/vm-probe" "$tmp"
adb -s "$ANDROID_SERIAL" shell chmod 700 "$tmp"
adb -s "$ANDROID_SERIAL" shell "$tmp"
