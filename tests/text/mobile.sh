#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
platform="${1:?expected ios or android}"
work=$(mktemp -d "${TMPDIR:-/tmp}/domport-text.XXXXXXXX")
app="dev.domport.textprobe.t$(basename "$work" | tr -dc '[:alnum:]' | tr '[:upper:]' '[:lower:]')"
installed=
created_simulator=
cleanup() {
    if [[ "${installed:-}" == yes ]]; then adb -s "$ANDROID_SERIAL" uninstall "$app" || true; fi
    if [[ -n "${created_simulator:-}" ]]; then
        xcrun simctl shutdown "$created_simulator" >/dev/null 2>&1 || true
        xcrun simctl delete "$created_simulator"
    fi
    rm -rf "$work"
}
trap cleanup EXIT
target="${CARGO_TARGET_DIR:-target}"
host="${DOMPORT_TEXT_HOST_TARGET_DIR:-$target}"
profile=dev
folder=debug
if [[ "${DOMPORT_TEXT_RELEASE:-0}" == 1 ]]; then profile=release; folder=release; fi
printf 'Linked Rust profile %s\n' "$profile"
cargo build --locked -p domport-core --target-dir "$host"
mkdir -p "$target"
out=$(cd "$target" && pwd)
rustc --edition 2024 -D warnings tests/text/verify.rs -L "dependency=$host/debug/deps" --extern "domport_core=$host/debug/libdomport_core.rlib" -o "$work/verify"
shasum -a 256 tests/text/verify.rs tests/text/surface.c crates/domport-core/src/text/{mod,wire}.rs
cflags=(-std=c17 -Wall -Wextra -Werror -Icontracts/include -Icrates/domport-ffi/src/text -Itests/text)
case "$platform" in
ios)
    if [[ -z "${DOMPORT_SIMULATOR:-}" ]]; then
        created_simulator="$(xcrun simctl create "Domport-W03-$$" \
            com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro com.apple.CoreSimulator.SimRuntime.iOS-26-5)"
        DOMPORT_SIMULATOR="$created_simulator"
        xcrun simctl boot "$DOMPORT_SIMULATOR"
    fi
    cargo build --locked --profile "$profile" -p domport-ffi --target aarch64-apple-ios-sim --target aarch64-apple-ios
    cp contracts/include/domport.h crates/domport-ffi/src/text/domport_text.h tests/text/surface.h "$work/"
    echo 'module DomportTextCore { header "surface.h" export * }' > "$work/module.modulemap"
    for sdk in iphoneos iphonesimulator; do
        target=arm64-apple-ios16.0
        triple=aarch64-apple-ios
        if [[ "$sdk" == iphonesimulator ]]; then target="$target-simulator"; triple="$triple-sim"; fi
        xcrun --sdk "$sdk" clang -target "$target" "${cflags[@]}" -c tests/text/surface.c -o "$work/surface.o"
        xcrun --sdk "$sdk" swiftc -swift-version 6 -warnings-as-errors -target "$target" -sdk "$(xcrun --sdk "$sdk" --show-sdk-path)" \
          -I "$work" platforms/ios/Text/{DomportText,DomportWebFonts}.swift tests/text/main.swift "$work/surface.o" "$out/$triple/$folder/libdomport.a" -o "$work/$sdk"
        file "$work/$sdk"
    done
    shasum -a 256 platforms/ios/Text/{DomportText,DomportWebFonts}.swift
    xcrun simctl bootstatus "$DOMPORT_SIMULATOR"
    xcrun simctl list devices booted | awk -v id="$DOMPORT_SIMULATOR" '/^-- / { runtime=$0 } index($0,id) { print runtime,$0 }'
    runner=(xcrun simctl spawn "$DOMPORT_SIMULATOR" "$work/iphonesimulator")
    ;;
android)
    : "${ANDROID_SERIAL:?choose an isolated emulator}"
    : "${ANDROID_HOME:?choose the Android SDK}"
    case "$ANDROID_SERIAL" in emulator-*) ;; *) echo 'expected emulator' >&2; exit 2 ;; esac
    [[ "$(adb -s "$ANDROID_SERIAL" shell getprop ro.kernel.qemu | tr -d '\r')" == 1 ]]
    abi="$(adb -s "$ANDROID_SERIAL" shell getprop ro.product.cpu.abi | tr -d '\r')"
    case "$abi" in
        arm64-v8a) triple=aarch64-linux-android; cc="${CC_aarch64_linux_android:?select the ARM64 NDK clang driver}" ;;
        x86_64) triple=x86_64-linux-android; cc="${CC_x86_64_linux_android:?select the x86_64 NDK clang driver}" ;;
        *) echo "unsupported emulator ABI $abi" >&2; exit 2 ;;
    esac
    cargo build --locked --profile "$profile" -p domport-ffi --target "$triple"
    library="$out/$triple/$folder"
    "$cc" "${cflags[@]}" -Iplatforms/android/text/src/main/cpp \
      -shared -fPIC tests/text/surface.c -L"$library" -ldomport -o "$work/libtextprobe.so"
    mkdir "$work/classes"
    jar="$ANDROID_HOME/platforms/android-36/android.jar"
    source=platforms/android/text/src/main/kotlin/dev/domport/DomportText.java
    font=platforms/android/text/src/main/kotlin/dev/domport/DomportWebFonts.java
    families=platforms/android/text/src/main/kotlin/dev/domport/CssFamilies.java
    metrics=platforms/android/text/src/main/kotlin/dev/domport/CssLineMetrics.java
    shasum -a 256 "$source" "$font" "$families" "$metrics" platforms/android/text/src/main/cpp/domport_text_android.h
    javac --release 17 -classpath "$jar" -d "$work/classes" "$source" "$font" "$families" "$metrics" tests/text/TextProbe.java
    tools="$ANDROID_HOME/build-tools/36.0.0"
    mkdir -p "$work/package/lib/$abi"
    "$tools/d8" --lib "$jar" --min-api 24 --output "$work/package" "$work/classes/dev/domport/"*.class
    cp "$library/libdomport.so" "$work/libtextprobe.so" "$work/package/lib/$abi/"
    cat > "$work/AndroidManifest.xml" <<MANIFEST
<manifest xmlns:android="http://schemas.android.com/apk/res/android" package="$app">
  <uses-sdk android:minSdkVersion="24" android:targetSdkVersion="36"/>
  <application android:allowBackup="false" android:testOnly="true" android:extractNativeLibs="true"/>
  <instrumentation android:name="dev.domport.TextProbe" android:targetPackage="$app"/>
</manifest>
MANIFEST
    "$tools/aapt2" link -I "$jar" --manifest "$work/AndroidManifest.xml" -o "$work/unsigned.apk"
    (cd "$work/package" && zip -q -0 "$work/unsigned.apk" classes.dex lib/"$abi"/*.so)
    "$tools/zipalign" -f 4 "$work/unsigned.apk" "$work/probe.apk"
    export DPT_PROBE_KEY_PASSWORD=$(openssl rand -hex 16)
    keytool -genkeypair -alias test -dname CN=DomportTest -keyalg RSA -keysize 2048 -validity 1 \
        -keystore "$work/test.p12" -storetype PKCS12 -storepass:env DPT_PROBE_KEY_PASSWORD >/dev/null
    "$tools/apksigner" sign --ks "$work/test.p12" --ks-pass env:DPT_PROBE_KEY_PASSWORD "$work/probe.apk"
    unset DPT_PROBE_KEY_PASSWORD
    adb -s "$ANDROID_SERIAL" shell getprop ro.build.fingerprint
    adb -s "$ANDROID_SERIAL" install -t "$work/probe.apk"
    installed=yes
    runner=(bash tests/text/instrument.sh "$app")
    ;;
*) echo 'expected either ios or android' >&2; exit 2 ;;
esac
"${runner[@]}" surface
"${runner[@]}" "font-$(openssl base64 -A -in tests/lifecycle/fonts/square.ttf)"
"$work/verify" "${runner[@]}"
