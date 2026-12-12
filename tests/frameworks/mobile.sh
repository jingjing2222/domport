#!/usr/bin/env bash
# Exercise rollback, recursion and the identical document stage on both ARM64 targets.
# A separate application run in run.mjs drives native controls with real platform input.
set -euo pipefail
cd "$(dirname "$0")/../.."
: "${DOMPORT_SIMULATOR:?Set a booted ARM64 iOS simulator UDID}"
: "${ANDROID_SERIAL:?Set a running ARM64 Android emulator serial}"
[[ "$ANDROID_SERIAL" =~ ^emulator-[0-9]+$ ]] || exit 2
work="${1:?Supply a fresh absolute path for evidence}"
[[ "$work" == /* && ! -e "$work" ]] || exit 2
mkdir -p "$work"
remote="/data/local/tmp/domport-framework-probe-$$"
droid() { adb -s "$ANDROID_SERIAL" "$@"; }
node tests/frameworks/references.mjs "$work/references"
cargo build --locked -p domport-runtime --example framework-probe --features framework-fixtures \
  --target aarch64-apple-ios-sim --target aarch64-linux-android
out=$(cd "${CARGO_TARGET_DIR:-target}" && pwd)
xcrun simctl list devices | awk -v id="$DOMPORT_SIMULATOR" '/^-- / { runtime=$0 } index($0,id) {print runtime,$0}'
xcrun simctl spawn "$DOMPORT_SIMULATOR" "$out/aarch64-apple-ios-sim/debug/examples/framework-probe" \
    "$work/references/assets" > "$work/ios.jsonl" 2> "$work/ios.log"
cat "$work/ios.log"
droid shell getprop ro.build.fingerprint
droid shell mkdir "$remote"
trap 'droid shell rm -rf "$remote"' EXIT
droid push "$work/references/assets" "$out/aarch64-linux-android/debug/examples/framework-probe" "$remote/"
droid shell chmod 700 "$remote/framework-probe"
droid shell "$remote/framework-probe" "$remote/assets" > "$work/android.jsonl" 2> "$work/android.log"
cat "$work/android.log"
node tests/frameworks/cores.mjs "$work"
