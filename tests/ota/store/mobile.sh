#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../../.."
: "${DOMPORT_SIMULATOR:?Boot an iOS simulator}"
: "${ANDROID_SERIAL:?Boot an Android ARM64 emulator}"
case "$ANDROID_SERIAL" in emulator-*) ;; *) exit 2;; esac
work=$(mktemp -d "${TMPDIR:-/tmp}/domport-version.XXXXXXXX")
remote="/data/local/tmp/$(basename "$work")"
cleanup() {
  adb -s "$ANDROID_SERIAL" shell rm -rf "$remote"
  rm -rf "$work"
}
trap cleanup EXIT
cargo build --locked -p domport-runtime --example version-probe \
  --target aarch64-apple-ios-sim --target aarch64-linux-android
out=$(cd "${CARGO_TARGET_DIR:-target}" && pwd)
mkdir "$work/data"
node tests/ota/store/generate.mjs "$work/data"
adb -s "$ANDROID_SERIAL" shell mkdir "$remote"
adb -s "$ANDROID_SERIAL" push "$work/data" "$out/aarch64-linux-android/debug/examples/version-probe" "$remote/"
adb -s "$ANDROID_SERIAL" shell chmod 700 "$remote/version-probe"
adb -s "$ANDROID_SERIAL" shell getprop ro.build.fingerprint
adb -s "$ANDROID_SERIAL" shell "$remote/version-probe" "$remote/data" | tee "$work/android"
xcrun simctl list devices | awk -v id="$DOMPORT_SIMULATOR" '/^-- /{runtime=$0}index($0,id){print runtime,$0}'
xcrun simctl spawn "$DOMPORT_SIMULATOR" "$out/aarch64-apple-ios-sim/debug/examples/version-probe" "$work/data" | tee "$work/ios"
for os in android ios; do
  test "$(grep -c "^$os version [12] " "$work/$os")" = 2
  test "$(grep -c "^$os active version [34] " "$work/$os")" = 2
  grep -Fxq "$os reclaimed version 2 after the final lease" "$work/$os"
  cut -d' ' -f2- "$work/$os" > "$work/$os.trace"
done
diff -u "$work/android.trace" "$work/ios.trace"
