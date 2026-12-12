#!/usr/bin/env bash
# Link both Apple slices as static libraries and exercise Android's shared
# library. The probe returns C results to the real P13 app on each target.
set -euo pipefail
cd "$(dirname "$0")/../../../.."
: "${DOMPORT_SIMULATOR:?Choose a booted isolated iOS simulator}"
: "${ANDROID_SERIAL:?Choose an isolated emulator}"
: "${CC_aarch64_linux_android:?Choose the NDK arm64 clang driver}"
case "$ANDROID_SERIAL" in emulator-*) ;; *) echo "Expected emulator" >&2; exit 2 ;; esac
cargo build --locked -p domport-ffi --target aarch64-apple-ios --target aarch64-apple-ios-sim --target aarch64-linux-android
out=$(cd "${CARGO_TARGET_DIR:-target}" && pwd)
work=$(mktemp -d "${TMPDIR:-/tmp}/domport-ext.XXXXXXXX")
remote="/data/local/tmp/$(basename "$work")"
cleanup() {
  adb -s "$ANDROID_SERIAL" shell rm -rf "$remote" || true
  rm -rf "$work"
}
trap cleanup EXIT
for file in examples/web/assets/extensions/{app.js,domport.requires.json}; do
  shasum -a 256 "$file"
  xxd -i "$file" >> "$work/inputs.h"
done
cflags=(-std=c11 -Wall -Wextra -Werror -Icontracts/include -I"$work" crates/domport-ffi/src/extensions/probe.c)
ios="$out/aarch64-apple-ios/debug/libdomport.a"
sim="$out/aarch64-apple-ios-sim/debug/libdomport.a"
android="$out/aarch64-linux-android/debug/libdomport.so"
xcrun --sdk iphoneos clang -target arm64-apple-ios16.0 "${cflags[@]}" "$ios" -o "$work/device"
xcrun --sdk iphonesimulator clang -target arm64-apple-ios16.0-simulator "${cflags[@]}" "$sim" -o "$work/simulator"
"$CC_aarch64_linux_android" "${cflags[@]}" -L"$(dirname "$android")" -ldomport -o "$work/probe"
shasum -a 256 "$ios" "$sim" "$android"
file "$work/device" "$work/simulator" "$work/probe"
xcrun simctl spawn "$DOMPORT_SIMULATOR" "$work/simulator"
adb -s "$ANDROID_SERIAL" shell getprop ro.build.fingerprint
adb -s "$ANDROID_SERIAL" shell mkdir "$remote"
adb -s "$ANDROID_SERIAL" push "$android" "$work/probe" "$remote/"
adb -s "$ANDROID_SERIAL" shell chmod 700 "$remote/probe"
adb -s "$ANDROID_SERIAL" shell "LD_LIBRARY_PATH=$remote $remote/probe"
