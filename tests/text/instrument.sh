#!/usr/bin/env bash
set -euo pipefail
output=$(adb -s "$ANDROID_SERIAL" shell am instrument -w -r -e request "$2" "$1/dev.domport.TextProbe")
case "$output" in
    *"INSTRUMENTATION_CODE: -1"*) printf '%s\n' "$output" | sed -n 's/^INSTRUMENTATION_RESULT: stream=//p' ;;
    *) echo "$output" >&2; exit 1 ;;
esac
