#!/usr/bin/env bash
# Run the standalone mobile probes on this gate's target. The virtual target
# runs the binaries. The device-only iOS link below has no execution credit.
set -euo pipefail
cd "$(dirname "$0")/../../.."
platform=${1:?expected ios or android}
evidence=${2:?expected a new absolute evidence directory}
[[ "$evidence" == /* && ! -e "$evidence" ]]
case "$platform" in
  ios)
    : "${DOMPORT_SIMULATOR:?expected the isolated booted simulator}"
    target=aarch64-apple-ios-sim
    ;;
  android)
    [[ "${ANDROID_SERIAL:-}" =~ ^emulator-[0-9]+$ ]]
    : "${CC_aarch64_linux_android:?expected the NDK arm64 clang driver}"
    target=aarch64-linux-android
    ;;
  *) exit 2 ;;
esac
mkdir "$evidence"
work=$(mktemp -d "${TMPDIR:-/tmp}/domport-mobile.XXXXXXXX")
remote="/data/local/tmp/$(basename "$work")"
ports=()
server=
installed=
droid() { adb -s "$ANDROID_SERIAL" "$@"; }
stop_fixture() {
  local pid="$server"
  server=
  # The fixture reads one control message. EOF alone on a named pipe can
  # leave the reader waiting while a simulator child retains a writer.
  if kill -0 "$pid" 2>/dev/null; then (printf 'close\n' >&7) || true; fi
  exec 7>&-
  wait "$pid"
}
cleanup() {
  if [[ -n "$server" ]]; then stop_fixture || true; fi
  for port in "${ports[@]:-}"; do
    [[ -z "$port" ]] || droid reverse --remove "tcp:$port" || true
  done
  if [[ -n "$installed" ]]; then droid shell rm -rf "$remote" || true; fi
  rm -rf "$work"
}
trap cleanup EXIT

if [[ "$platform" == android ]]; then
  [[ "$(droid shell getprop ro.product.cpu.abi | tr -d '\r')" == arm64-v8a ]]
  droid shell getprop ro.build.fingerprint > "$evidence/runtime"
  droid shell mkdir "$remote"
  installed=1
else
  xcrun simctl list devices | awk -v id="$DOMPORT_SIMULATOR" \
    '/^-- / {os=$0} index($0,id) && /\(Booted\)/ {print os,$0}' > "$evidence/runtime"
fi
test -s "$evidence/runtime"

# nativePrerequisites already built the FFI archives on the two Apple
# targets or the Android shared library. Build the normal runtime first.
out=$(cd "${CARGO_TARGET_DIR:-target}" && pwd)
debug="$out/$target/debug"
if [[ "$platform" == ios ]]; then
  cargo build --locked -p domport-ffi --target aarch64-apple-ios --target "$target"
else
  cargo build --locked -p domport-ffi --target "$target"
fi

# Check ordinary exports before compiling any fixture-enabled binary.
# Apple archives contain embedded Rust bitcode. Read the native symbol
# tables without asking Xcode to parse a potentially newer LLVM dialect.
export LC_ALL=C
if [[ "$platform" == ios ]]; then
  for slice in aarch64-apple-ios "$target"; do
    xcrun nm --no-llvm-bc -gU "$out/$slice/debug/libdomport.a" |
      awk '$3 ~ /^_dp_/ { print substr($3,2) }' | sort > "$evidence/$slice.exports"
  done
else
  "$(dirname "$CC_aarch64_linux_android")/llvm-nm" -D --defined-only "$debug/libdomport.so" |
    awk '$3 ~ /^dp_/ { print $3 }' | sort > "$evidence/$target.exports"
fi

cargo build --locked --target "$target" -p domport-runtime \
  --example vm-probe --example bundle-probe --example webidl-probe \
  --example isolation-probe --example data-probe --example version-probe
if [[ "$platform" == android ]]; then
  droid push "$debug/libdomport.so" "$remote/"
fi
# Each process reads real files at runtime. Only public fixtures, binaries
# and transient loopback server configuration enter the private working dir.
execute_probe() {
  local order=$1 binary=$2
  shift 2
  local program=${binary##*/} argument
  local args=()
  printf '%s %s %s\n' "$order" "$target" "$(shasum -a 256 "$binary" | cut -d' ' -f1)" >> "$evidence/binaries"
  if [[ "$platform" == ios ]]; then
    xcrun simctl spawn "$DOMPORT_SIMULATOR" "$binary" "$@" > "$evidence/$order.stdout" 2> "$evidence/$order.stderr"
  else
    droid push "$binary" "$remote/"
    droid shell chmod 700 "$remote/$program"
    for argument in "$@"; do
      droid push "$argument" "$remote/"
      args+=("$remote/${argument##*/}")
    done
    droid shell "LD_LIBRARY_PATH=$remote" "$remote/$program" ${args[@]+"${args[@]}"} > "$evidence/$order.stdout" 2> "$evidence/$order.stderr"
  fi
  test -s "$evidence/$order.stdout"
  echo "Executed $order on $target"
}

execute_probe P02 "$debug/examples/vm-probe"
abi() {
  local order=$1 source=$2 file
  shift 2
  mkdir "$work/$order"
  for file in "$@"; do xxd -i "$file" >> "$work/$order/inputs.h"; done
  local flags=(-std=c11 -Wall -Wextra -Werror -Icontracts/include -I"$work/$order" "$source")
  if [[ "$platform" == ios ]]; then
    xcrun --sdk iphoneos clang -target arm64-apple-ios16.0 "${flags[@]}" \
      "$out/aarch64-apple-ios/debug/libdomport.a" -o "$work/$order/device"
    xcrun --sdk iphonesimulator clang -target arm64-apple-ios16.0-simulator "${flags[@]}" \
      "$debug/libdomport.a" -o "$work/$order/probe"
  else
    "$CC_aarch64_linux_android" "${flags[@]}" -L"$debug" -ldomport -o "$work/$order/probe"
  fi
  execute_probe "$order" "$work/$order/probe"
}
abi P07 crates/domport-ffi/tests/surface/probe.c contracts/fixtures/{render.js,mount-1.bin,mount-2.bin}
abi P08 crates/domport-ffi/src/extensions/probe.c examples/web/assets/extensions/{app.js,domport.requires.json}
node examples/web/build.mjs --check --deploy "$work"
execute_probe P13 "$debug/examples/bundle-probe" "$work/$platform"
node tests/webidl/consumers.mjs "$work/bundles"
execute_probe W05 "$debug/examples/webidl-probe" "$work/bundles"
execute_probe W10 "$debug/examples/isolation-probe"

mkfifo "$work/stop"
node tests/data/fixture.mjs < "$work/stop" > "$work/network.json" &
server=$!
exec 7>"$work/stop"
for _ in {1..200}; do
  [[ -s "$work/network.json" ]] && break
  kill -0 "$server"
  sleep 0.1
done
test -s "$work/network.json"
if [[ "$platform" == android ]]; then
  for origin in first second; do
    port=$(node -p 'new URL(require(process.argv[1])[process.argv[2]]).port' "$work/network.json" "$origin")
    droid reverse --no-rebind "tcp:$port" "tcp:$port"
    ports+=("$port")
  done
fi
execute_probe W11 "$debug/examples/data-probe" "$work/network.json"
stop_fixture

mkdir "$work/releases"
node tests/ota/store/generate.mjs "$work/releases"
node --input-type=module - "$work/releases" "$evidence" <<'NODE'
import { archiveVersionInputs } from './tests/e2e/full/arm64.mjs'
archiveVersionInputs(process.argv[2], process.argv[3])
NODE
execute_probe O02 "$debug/examples/version-probe" "$work/releases"

cargo build --locked --target "$target" -p domport-runtime --features framework-fixtures --example framework-probe
node tests/frameworks/references.mjs "$evidence/references"
execute_probe W06 "$debug/examples/framework-probe" "$evidence/references/assets"
