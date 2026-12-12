#!/usr/bin/env bash
# Both executables read real files at runtime. Compare digests reported by
# those processes, never names, copies in the checkout or embedded constants.
set -euo pipefail
cd "$(dirname "$0")/../.."
: "${DOMPORT_SIMULATOR:?Set an isolated booted iOS simulator UDID}"
: "${ANDROID_SERIAL:?Set a running Android emulator serial}"
case "$ANDROID_SERIAL" in emulator-*) ;; *) echo 'Expected an emulator' >&2; exit 2;; esac

out=${CARGO_TARGET_DIR:-target}
work=$(mktemp -d "${TMPDIR:-/tmp}/domport-bundle.XXXXXXXX")
remote="/data/local/tmp/$(basename "$work")"
cleanup() {
  adb -s "$ANDROID_SERIAL" shell rm -rf "$remote"
  rm -rf "$work"
}
trap cleanup EXIT

node examples/web/build.mjs --check --deploy "$work" | tee "$work/expected"
cargo build --locked -p domport-runtime --example bundle-probe \
  --target aarch64-apple-ios-sim --target aarch64-linux-android
out=$(cd "$out" && pwd)
xcrun simctl list devices | awk -v id="$DOMPORT_SIMULATOR" '/^-- / { runtime=$0 } index($0,id) {print runtime,$0}'
xcrun simctl spawn "$DOMPORT_SIMULATOR" "$out/aarch64-apple-ios-sim/debug/examples/bundle-probe" "$work/ios" | tee "$work/ios.log"
adb -s "$ANDROID_SERIAL" shell getprop ro.build.fingerprint
adb -s "$ANDROID_SERIAL" shell mkdir "$remote"
adb -s "$ANDROID_SERIAL" push "$work/android" "$out/aarch64-linux-android/debug/examples/bundle-probe" "$remote/"
adb -s "$ANDROID_SERIAL" shell chmod 700 "$remote/bundle-probe"
adb -s "$ANDROID_SERIAL" shell "$remote/bundle-probe" "$remote/android" | tee "$work/android.log"

for os in ios android; do
  sed "s/^/$os /" "$work/expected" > "$work/$os.expected"
  diff -u "$work/$os.expected" "$work/$os.log"
done
