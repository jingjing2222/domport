#!/usr/bin/env bash
# Link a single JNI shared object. The document VM and DOM live in Rust.
set -euo pipefail
cd "$(dirname "$0")/../../.."
abi=${1:?supply an Android ABI}
destination=${2:?supply the jniLibs build directory}
profile=${3:-debug}
case "$abi" in
  arm64-v8a) target=aarch64-linux-android ;;
  x86_64) target=x86_64-linux-android ;;
  *) echo "Unsupported Android ABI $abi" >&2; exit 2 ;;
esac
case $(uname -s) in
  Darwin) host=darwin-x86_64 ;;
  Linux) host=linux-x86_64 ;;
  *) echo "Unsupported build host" >&2; exit 2 ;;
esac
ndk="${ANDROID_HOME:-${ANDROID_SDK_ROOT:?Set ANDROID_HOME}}/ndk/27.1.12297006/toolchains/llvm/prebuilt/$host"
cc="$ndk/bin/${target}24-clang"
suffix=${target//-/_}
export "CC_$suffix=$cc" "AR_$suffix=$ndk/bin/llvm-ar"
export "BINDGEN_EXTRA_CLANG_ARGS_$suffix=--target=${target}24 --sysroot=$ndk/sysroot"
export "CARGO_TARGET_$(echo "$suffix" | tr '[:lower:]' '[:upper:]')_LINKER=$cc"
args=(--locked -p domport-ffi --target "$target")
case "$profile" in
  debug) ;;
  release) args+=(--release) ;;
  *) echo "Expected debug or release" >&2; exit 2 ;;
esac
sources=(platforms/android/runtime/src/main/cpp/*.c platforms/android/recovery/src/main/cpp/*.c)
if [[ "${4:-default}" == "framework-fixtures" ]]; then
    args+=(--features framework-fixtures)
    sources+=(-Icrates/domport-ffi/src/frameworks tests/frameworks/android/fixture.c)
fi
if [[ "${4:-default}" == "performance-probe" ]]; then
    [[ "$profile" == release && "${DOMPORT_REMOTE_TEST_CA:-0}" == 1 ]] || exit 2
    args+=(--features web-scene)
    sources+=(tests/performance/android/fixture.c)
fi
if [[ "${4:-default}" == startup-probe ]]; then
    [[ "$profile" == release && "${DOMPORT_REMOTE_TEST_CA:-0}" == 1 ]] || exit 2
    args+=(--features startup-probe)
    sources+=(tests/bench-startup/android/fixture.c)
fi
if [[ "${DOMPORT_REMOTE_TEST_CA:-0}" == "1" ]]; then
    args+=(--features remote-test-ca)
fi
cargo build "${args[@]}"
out="$destination/$abi"
mkdir -p "$out"
"$cc" -std=c17 -O2 -Wall -Wextra -Werror -fPIC -shared -fvisibility=hidden \
    -Wl,--exclude-libs,ALL -Wl,--gc-sections -Wl,-z,defs -Wl,-z,max-page-size=16384 \
    -Wl,-soname,libdomport_android.so -Icontracts/include \
    -Icrates/domport-ffi/src/extensions -Icrates/domport-ffi/src/text -Icrates/domport-ffi/src/recovery \
    -Iplatforms/android/text/src/main/cpp \
    -Icrates/domport-ffi/src/pointer platforms/android/scroll/src/main/cpp/*.c \
    -Icrates/domport-ffi/src/images -Iplatforms/android/images/src/main/cpp \
    -Icrates/domport-ffi/src/remote platforms/android/remote/src/main/cpp/*.c \
    -Icrates/domport-ffi/src/forms platforms/android/editing/src/main/cpp/*.c \
    -Icrates/domport-ffi/src/accessibility platforms/android/accessibility/src/main/cpp/*.c \
    -Icrates/domport-ffi/src/sources platforms/android/appsource/src/main/cpp/*.c \
    "${sources[@]}" \
    "${CARGO_TARGET_DIR:-target}/$target/$profile/libdomport.a" -ldl -llog -lm \
    -o "$out/libdomport_android.so"
