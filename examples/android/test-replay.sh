#!/usr/bin/env bash
set -euo pipefail
cd "$(git -C "$(dirname "$0")" rev-parse --show-toplevel)"
out=${1:?Pass a new absolute output directory}
[[ "$out" == /* ]] || { echo "Use an absolute output directory" >&2; exit 2; }
case "${ANDROID_SERIAL:-}" in emulator-*) ;; *) echo "Use a dedicated Android emulator" >&2; exit 2 ;; esac
mkdir -p "$(dirname "$out")"
mkdir "$out"
adb -s "$ANDROID_SERIAL" get-state
(cd platforms/android && ./gradlew -PdomportProvisional=true --max-workers 2 :domport-android:testDebugUnitTest \
  :domport-android:assembleDebug :playground:assembleDebug) | tee "$out/gradle.log"
node examples/android/replay.mjs "$out" "$(git rev-parse HEAD)"
