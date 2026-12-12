#!/usr/bin/env bash
# Add one example to a temporary manifest and keep the source tree and lock intact.
set -euo pipefail
cd "$(dirname "$0")/../../.."
platform=${1:?Supply ios, android or host}
out=${2:?Supply an absolute artifact directory}
[[ "$out" = /* && -d "$out" ]]
work=$(mktemp -d "${TMPDIR:-/tmp}/domport-render.XXXXXXXX")
trap 'rm -rf "$work"' EXIT
mkdir -p "$work/crates/domport-ffi"
cp Cargo.toml Cargo.lock "$work/"
for path in contracts generated tests examples platforms crates/domport-core crates/domport-runtime; do
    ln -s "$PWD/$path" "$work/$path"
done
for path in src build.rs tests; do
    ln -s "$PWD/crates/domport-ffi/$path" "$work/crates/domport-ffi/$path"
done
cp crates/domport-ffi/Cargo.toml "$work/crates/domport-ffi/"
cat >> "$work/crates/domport-ffi/Cargo.toml" <<'TOML'

[[example]]
name = "render-roundtrip"
path = "../../tests/e2e/render/probe.rs"
TOML
args=()
prefix=""
case "$platform" in
    ios) target=aarch64-apple-ios-sim ;;
    host) target="" ;;
    android)
        [[ "${ANDROID_SERIAL:-}" =~ ^emulator-[0-9]+$ ]]
        case $(adb -s "$ANDROID_SERIAL" shell getprop ro.product.cpu.abi | tr -d '\r') in
            arm64-v8a) target=aarch64-linux-android ;;
            x86_64) target=x86_64-linux-android ;;
            *) exit 1 ;;
        esac
        case $(uname -s) in
            Darwin) host=darwin-x86_64 ;;
            Linux) host=linux-x86_64 ;;
            *) exit 1 ;;
        esac
        ndk="${ANDROID_HOME:-${ANDROID_SDK_ROOT:?Set ANDROID_HOME}}/ndk/27.1.12297006/toolchains/llvm/prebuilt/$host"
        cc="$ndk/bin/${target}24-clang"
        suffix=${target//-/_}
        export "CC_$suffix=$cc" "AR_$suffix=$ndk/bin/llvm-ar"
        export "BINDGEN_EXTRA_CLANG_ARGS_$suffix=--target=${target}24 --sysroot=$ndk/sysroot"
        export "CARGO_TARGET_$(echo "$suffix" | tr '[:lower:]' '[:upper:]')_LINKER=$cc"
        ;;
    *) exit 2 ;;
esac
if [[ -n "$target" ]]; then args=(--target "$target"); prefix="$target/"; fi
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$PWD/target}"
cargo build --locked --manifest-path "$work/Cargo.toml" -p domport-ffi --example render-roundtrip ${args[@]+"${args[@]}"}
binary="$CARGO_TARGET_DIR/${prefix}debug/examples/render-roundtrip"
file "$binary"
shasum -a 256 "$binary"
case "$platform" in
    host) "$binary" > "$out/probe.log" ;;
    ios) xcrun simctl spawn "${3:?Supply the suite simulator}" "$binary" > "$out/probe.log" ;;
    android)
        remote="/data/local/tmp/$(basename "$work")"
        cleanup() {
            adb -s "$ANDROID_SERIAL" shell rm -f "$remote"
            rm -rf "$work"
        }
        trap cleanup EXIT
        adb -s "$ANDROID_SERIAL" push "$binary" "$remote"
        adb -s "$ANDROID_SERIAL" shell chmod 700 "$remote"
        adb -s "$ANDROID_SERIAL" shell "$remote" > "$out/probe.log"
        ;;
esac
grep '^complete$' "$out/probe.log"
