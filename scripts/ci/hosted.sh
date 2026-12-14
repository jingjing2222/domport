#!/usr/bin/env bash
# For ephemeral GitHub-hosted VMs only. Local users call run.mjs directly.
set -euo pipefail
[[ "${GITHUB_ACTIONS:-}" == true && -d "${RUNNER_TEMP:?}" ]] || exit 2
mode="${1:?fast or integration}"
platform="${2:-shared}"
case "$mode-$platform" in
    fast-shared|integration-ios|integration-android) ;;
    *) echo "Invalid hosted check" >&2; exit 2 ;;
esac
out="$RUNNER_TEMP/domport"
mkdir "$out"
exec > >(tee "$out/hosted.log") 2>&1
echo "Preparing $mode $platform on $RUNNER_OS $RUNNER_ARCH for $DOMPORT_SHA"
[[ "$(git rev-parse HEAD)" == "$DOMPORT_SHA" ]]
export RUNNER="github-$RUNNER_OS-$RUNNER_ARCH"
export CARGO_TARGET_DIR="$RUNNER_TEMP/target"
export RUSTUP_TOOLCHAIN=1.96.1
npm install --prefix "$RUNNER_TEMP/manager" --ignore-scripts --no-audit --no-fund pnpm@11.17.0
export PATH="$RUNNER_TEMP/manager/node_modules/.bin:$PATH"
rustup toolchain install "$RUSTUP_TOOLCHAIN" --profile minimal --component clippy,rustfmt --no-self-update
if [[ "$RUNNER_OS" == Linux ]]; then
    for lib in /usr/lib/llvm-*/lib/libclang.so* /usr/lib/llvm-*/lib/libclang-[0-9]*.so*; do
        if [[ -e "$lib" ]]; then
            LIBCLANG_PATH="$(dirname "$lib")"
            export LIBCLANG_PATH
            break
        fi
    done
fi

emulator_pid=
simulator_id=
cleanup() {
    if [[ -n "$simulator_id" ]]; then
        xcrun simctl shutdown "$simulator_id" || true
        xcrun simctl delete "$simulator_id" || true
    fi
    if [[ -n "$emulator_pid" ]]; then
        adb -s "$ANDROID_SERIAL" emu kill >/dev/null 2>&1 || kill "$emulator_pid" || true
        wait "$emulator_pid" || true
    fi
}
trap cleanup EXIT

case "$platform" in
    shared)
        # The S04 fast lane compares the live QuickJS trace with both real
        # browsers. Resolve the platform binaries from the locked Playwright
        # package even on a fresh Linux runner with no preinstalled browsers.
        if [[ "$mode" == fast && -f tests/script-order/reference.mjs ]]; then
            pnpm install --frozen-lockfile
            export PLAYWRIGHT_BROWSERS_PATH="$RUNNER_TEMP/references"
            pnpm exec playwright install --with-deps --only-shell chromium webkit
        fi
        ;;
    ios)
        rustup target add aarch64-apple-ios aarch64-apple-ios-sim
        dev=/Applications/Xcode_26.6.app/Contents/Developer
        if [[ ! -d "$dev" ]]; then dev="$(xcode-select --print-path)"; fi
        export DEVELOPER_DIR="$dev"
        export LIBCLANG_PATH="$dev/Toolchains/XcodeDefault.xctoolchain/usr/lib"
        export IPHONEOS_DEPLOYMENT_TARGET=16.0
        device_sdk="$(xcrun --sdk iphoneos --show-sdk-path)"
        simulator_sdk="$(xcrun --sdk iphonesimulator --show-sdk-path)"
        export BINDGEN_EXTRA_CLANG_ARGS_aarch64_apple_ios="--target=arm64-apple-ios16.0 -isysroot $device_sdk"
        export BINDGEN_EXTRA_CLANG_ARGS_aarch64_apple_ios_sim="--target=arm64-apple-ios16.0-simulator -isysroot $simulator_sdk"
        ;;
    android)
        rustup target add aarch64-linux-android x86_64-linux-android
        export PATH="$ANDROID_HOME/platform-tools:$ANDROID_HOME/cmdline-tools/latest/bin:$ANDROID_HOME/emulator:$PATH"
        sdkmanager "platforms;android-36" "build-tools;36.0.0" "ndk;27.1.12297006" "cmake;3.22.1"
        if [[ -f examples/rn/android/application/build.gradle.kts ]]; then
            sdkmanager "ndk;29.0.14206865"
        fi
        ndk="$ANDROID_HOME/ndk/27.1.12297006/toolchains/llvm/prebuilt/linux-x86_64"
        export CARGO_TARGET_AARCH64_LINUX_ANDROID_LINKER="$ndk/bin/aarch64-linux-android24-clang"
        export CC_aarch64_linux_android="$CARGO_TARGET_AARCH64_LINUX_ANDROID_LINKER"
        export AR_aarch64_linux_android="$ndk/bin/llvm-ar"
        export BINDGEN_EXTRA_CLANG_ARGS_aarch64_linux_android="--target=aarch64-linux-android24 --sysroot=$ndk/sysroot"
        export CARGO_TARGET_X86_64_LINUX_ANDROID_LINKER="$ndk/bin/x86_64-linux-android24-clang"
        export CC_x86_64_linux_android="$CARGO_TARGET_X86_64_LINUX_ANDROID_LINKER"
        export AR_x86_64_linux_android="$ndk/bin/llvm-ar"
        export BINDGEN_EXTRA_CLANG_ARGS_x86_64_linux_android="--target=x86_64-linux-android24 --sysroot=$ndk/sysroot"
        # This emulator is development evidence only. Use the existing KVM
        # group for the emulator process on the disposable Linux runner. No
        # global device mode, udev rule, group membership or ACL changes.
        image='system-images;android-36;google_apis;x86_64'
        sdkmanager emulator "$image"
        export ANDROID_AVD_HOME="$RUNNER_TEMP/avd"
        mkdir "$ANDROID_AVD_HOME"
        avdmanager create avd --name domport --package "$image" --device pixel_6 <<<no
        export ANDROID_SERIAL=emulator-5584
        emulator_command=("$ANDROID_HOME/emulator/emulator")
        if [[ ! -w /dev/kvm && -c /dev/kvm && "${RUNNER_ENVIRONMENT:-}" == github-hosted &&
              "$(stat -c %G /dev/kvm)" == kvm && "$(id -u)" != 0 ]]; then
            uid="$(id -u)"
            gid="$(id -g)"
            kvm_gid="$(stat -c %g /dev/kvm)"
            # Only the trusted system setpriv utility runs as root. It drops
            # credentials before execution of the emulator or any SDK code.
            with_kvm=(sudo -n /usr/bin/setpriv --reuid "$uid" --regid "$gid"
                --groups "$(id -G | tr ' ' ','),$kvm_gid" --no-new-privs --)
            "${with_kvm[@]}" /usr/bin/id
            [[ "$("${with_kvm[@]}" /usr/bin/id -u)" == "$uid" ]]
            "${with_kvm[@]}" /usr/bin/test -w /dev/kvm
            emulator_command=("${with_kvm[@]}" /usr/bin/env "HOME=$HOME" "USER=$(id -un)"
                "PATH=$PATH" "ANDROID_HOME=$ANDROID_HOME" "ANDROID_SDK_ROOT=$ANDROID_HOME"
                "ANDROID_AVD_HOME=$ANDROID_AVD_HOME" "$ANDROID_HOME/emulator/emulator")
        fi
        if "${emulator_command[@]}" -accel-check >"$out/accel.log" 2>&1; then
            accel=on
            boot_seconds=300
        else
            echo "KVM unavailable, running development smoke tests in software"
            accel=off
            boot_seconds=600
        fi
        cat "$out/accel.log"
        "${emulator_command[@]}" -avd domport -port 5584 -no-window -no-boot-anim -no-audio \
            -accel "$accel" -no-snapshot -gpu swiftshader -cores 2 -memory 2048 \
            >"$out/emulator.log" 2>&1 &
        emulator_pid=$!
        deadline=$((SECONDS + boot_seconds))
        until [[ "$(timeout 10 adb -s "$ANDROID_SERIAL" shell getprop sys.boot_completed 2>/dev/null | tr -d '\r' || true)" == 1 ]]; do
            if ! kill -0 "$emulator_pid" 2>/dev/null || (( SECONDS >= deadline )); then
                echo "The hosted emulator failed to boot"
                tail -80 "$out/emulator.log"
                exit 1
            fi
            sleep 2
        done
        [[ "$(adb -s "$ANDROID_SERIAL" shell getprop ro.product.cpu.abi | tr -d '\r')" == x86_64 ]]
        ;;
esac

# URL and lifecycle integration tests compare their actual engine traces
# with the pinned browsers. Make them available before starting the lane.
if [[ "$platform" == ios ]]; then
    pnpm install --frozen-lockfile
    export PLAYWRIGHT_BROWSERS_PATH="$RUNNER_TEMP/references"
    pnpm exec playwright install --only-shell chromium webkit
    if [[ -f examples/rn/ios/project.rb ]]; then
        if [[ -x /opt/homebrew/opt/ruby/bin/ruby ]]; then
            export PATH="/opt/homebrew/opt/ruby/bin:$PATH"
        fi
        export GEM_HOME="$RUNNER_TEMP/ruby-gems"
        export PATH="$GEM_HOME/bin:$PATH"
        gem install xcodeproj --version 1.28.1 --no-document
        DOMPORT_RUBY="$(command -v ruby)"
        export DOMPORT_RUBY
        "$DOMPORT_RUBY" -rxcodeproj -e "abort unless Xcodeproj::VERSION == '1.28.1'"
    fi
    if [[ -f tests/ordering/hosted.mjs || -f tests/e2e/remote/hosted.mjs ]]; then
        simulator_id="$(xcrun simctl create "Domport-hosted-$$" com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro \
            com.apple.CoreSimulator.SimRuntime.iOS-26-5)"
        xcrun simctl bootstatus "$simulator_id" -b
        export DOMPORT_SIMULATOR="$simulator_id"
    fi
elif [[ "$platform" == android && -f tests/frameworks/hosted.mjs ]]; then
    pnpm install --frozen-lockfile
    export PLAYWRIGHT_BROWSERS_PATH="$RUNNER_TEMP/references"
    pnpm exec playwright install --with-deps --only-shell chromium webkit
fi

args=("$mode" --sha "$DOMPORT_SHA" --out "$out/checks")
if [[ "$mode" == integration ]]; then args+=(--platform "$platform"); fi
node scripts/ci/run.mjs "${args[@]}"

# Service checks run on compatible hosts separately from product results.
if [[ "$platform" == ios ]]; then
    node scripts/ci/run.mjs services --service references --sha "$DOMPORT_SHA" --out "$out/references"
elif [[ "$platform" == android ]]; then
    node scripts/ci/run.mjs services --service wordpress --sha "$DOMPORT_SHA" --out "$out/wordpress"
fi
