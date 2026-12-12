#!/bin/bash
set -euo pipefail

# Keep the simulator, generated builds and evidence separate from the checkout.
cd "$(git -C "$(dirname "$0")" rev-parse --show-toplevel)"
export DEVELOPER_DIR="${DEVELOPER_DIR:-/Applications/Xcode.app/Contents/Developer}"
out="${1:?Pass a new output directory for the evidence}"
mkdir -p "$(dirname "$out")"
mkdir "$out"
out="$(cd "$out" && pwd)"
sha="$(git rev-parse HEAD)"
build="$(mktemp -d "${TMPDIR:-/tmp}/domport-replay.XXXXXXXX")"
device=
cleanup() {
    if [[ -n "$device" ]]; then
        xcrun simctl shutdown "$device" >/dev/null 2>&1 || true
        xcrun simctl delete "$device"
    fi
    rm -rf -- "$build"
}
trap cleanup EXIT

device="$(xcrun simctl create "Domport-P04-$$" com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro \
    com.apple.CoreSimulator.SimRuntime.iOS-26-5)"
echo "Provisional UIKit contract replay on dedicated iPhone 17 Pro, iOS 26.5"
xcodebuild -version
xcrun simctl boot "$device"
swift test --package-path platforms/ios --scratch-path "$build/swift" -j 2 2>&1 | tee "$out/swift.log"
xcrun simctl bootstatus "$device" >"$out/boot.log"
options=(-destination "platform=iOS Simulator,id=$device" -jobs 2 -parallel-testing-enabled NO)
(
    cd platforms/ios
    xcodebuild -scheme Domport "${options[@]}" -derivedDataPath "$build/sdk" \
        -resultBundlePath "$out/sdk.xcresult" test
) >"$out/sdk.log" 2>&1 || { tail -80 "$out/sdk.log"; exit 1; }
xcodebuild -project examples/ios/DomportPlayground.xcodeproj -scheme DomportPlayground \
    "${options[@]}" -derivedDataPath "$build/ui" -resultBundlePath "$out/ui.xcresult" \
    DOMPORT_BUILD_SHA="$sha" DOMPORT_RUNNER="${RUNNER:-local-arm64}" test \
    >"$out/ui.log" 2>&1 || { tail -80 "$out/ui.log"; exit 1; }
for suite in sdk ui; do
    xcrun xcresulttool get test-results summary --path "$out/$suite.xcresult" >"$out/$suite.json"
done
xcrun xcresulttool export attachments --path "$out/ui.xcresult" --output-path "$out/attachments"
container="$(xcrun simctl get_app_container "$device" dev.domport.playground data)"
cp "$container/Documents/mount-trace.json" "$out/"
node examples/ios/check-replay.mjs "$out" "$sha"
