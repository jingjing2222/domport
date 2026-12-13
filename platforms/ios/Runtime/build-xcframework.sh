#!/usr/bin/env bash
# Produce the optional binary dependency outside the source checkout.
set -euo pipefail
cd "$(dirname "$0")/../../.."
output="${1:?Pass a new absolute DomportCore.xcframework output path}"
[[ "$output" == /*/DomportCore.xcframework && ! -e "$output" ]] || exit 2
profile="${2:-debug}"
case "$profile" in
    debug) cargo_profile=dev ;;
    release) cargo_profile=release ;;
    *) echo "Expected debug or release" >&2; exit 2 ;;
esac
headers="$(mktemp -d "${TMPDIR:-/tmp}/domport-headers.XXXXXXXX")"
trap 'rm -rf "$headers"' EXIT
cp contracts/include/domport.h crates/domport-ffi/src/extensions/domport_extensions.h crates/domport-ffi/src/pointer/domport_pointer.h crates/domport-ffi/src/forms/domport_forms.h crates/domport-ffi/src/accessibility/domport_accessibility.h "$headers/"
echo 'module DomportCore { header "domport.h" header "domport_extensions.h" header "domport_pointer.h" header "domport_forms.h" header "domport_accessibility.h" export * }' > "$headers/module.modulemap"
if [[ -f crates/domport-ffi/src/text/domport_text.h && -f platforms/ios/Text/DomportText.swift ]]; then
    cp crates/domport-ffi/src/text/domport_text.h "$headers/"
    echo 'module DomportTextCore { header "domport_text.h" export * }' >> "$headers/module.modulemap"
fi
cp crates/domport-ffi/src/images/domport_images.h "$headers/"
echo 'module DomportImageCore { header "domport_images.h" export * }' >> "$headers/module.modulemap"
cp crates/domport-ffi/src/recovery/domport_recovery.h "$headers/"
echo 'module DomportRecoveryCore { header "domport_recovery.h" export * }' >> "$headers/module.modulemap"
features=()
if [[ "${DOMPORT_FRAMEWORK_FIXTURES:-0}" == "1" ]]; then
    cp crates/domport-ffi/src/frameworks/domport_frameworks.h "$headers/"
    echo 'module DomportFrameworkCore { header "domport_frameworks.h" export * }' >> "$headers/module.modulemap"
    features+=(--features framework-fixtures)
fi
cp crates/domport-ffi/src/remote/domport_remote.h "$headers/"
echo 'module DomportRemoteCore { header "domport_remote.h" export * }' >> "$headers/module.modulemap"
cp crates/domport-ffi/src/sources/domport_sources.h "$headers/"
echo 'module DomportAppCore { header "domport_sources.h" export * }' >> "$headers/module.modulemap"
if [[ "${DOMPORT_REMOTE_TEST_CA:-0}" == "1" ]]; then
    features+=(--features remote-test-ca)
fi
cargo build --locked -p domport-ffi ${features[@]+"${features[@]}"} --target aarch64-apple-ios --target aarch64-apple-ios-sim \
    --profile "$cargo_profile"
lib="$(cd "${CARGO_TARGET_DIR:-target}" && pwd)"
device="$lib/aarch64-apple-ios/$profile/libdomport.a"
sim="$lib/aarch64-apple-ios-sim/$profile/libdomport.a"
shasum -a 256 "$device" "$sim" "$headers"/*.h
mkdir -p "$(dirname "$output")"
xcodebuild -create-xcframework \
    -library "$device" -headers "$headers" \
    -library "$sim" -headers "$headers" \
    -output "$output"
