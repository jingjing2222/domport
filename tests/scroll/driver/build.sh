#!/usr/bin/env bash
set -euo pipefail
: "${ANDROID_HOME:?choose Android SDK}"
tools="$ANDROID_HOME/build-tools/36.0.0"
jar="$ANDROID_HOME/platforms/android-36/android.jar"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
mkdir "$work/classes" "$work/dex"
javac --release 17 -classpath "$jar" -d "$work/classes" tests/scroll/driver/Swipe.java
"$tools/d8" --lib "$jar" --min-api 28 --output "$work/dex" "$work/classes/dev/domport/swipedriver/Swipe.class"
"$tools/aapt2" link -I "$jar" --manifest tests/scroll/driver/AndroidManifest.xml -o "$work/unsigned.apk"
(cd "$work/dex" && zip -q -0 "$work/unsigned.apk" classes.dex)
"$tools/zipalign" -f 4 "$work/unsigned.apk" "$work/aligned.apk"
export DP_DRIVER_PASSWORD="$(openssl rand -hex 16)"
keytool -genkeypair -alias driver -dname CN=DomportTest -keyalg RSA -keysize 2048 -validity 1 \
    -keystore "$work/test.p12" -storetype PKCS12 -storepass:env DP_DRIVER_PASSWORD >/dev/null
"$tools/apksigner" sign --ks "$work/test.p12" --ks-pass env:DP_DRIVER_PASSWORD --out "$1" "$work/aligned.apk"
