# UIKit document runtime

Run the linked app from a clean checkout on the arm64 Mac and iOS simulator
specified in `contracts/matrix/runners.json`. Select Xcode via `DEVELOPER_DIR`.
Install both Rust targets with `rustup target add aarch64-apple-ios aarch64-apple-ios-sim`.
The cross-compiler environment used on a clean runner is in `scripts/ci/hosted.sh`.

```sh
out=$(mktemp -d)
node platforms/ios/RuntimeTests/run.mjs --stage integration --platform ios \
  --sha "$(git rev-parse HEAD)" --out "$out/runtime"
```

The runner stages the package, example app and fixtures in a temporary directory.
It invokes `platforms/ios/Runtime/build-xcframework.sh` to generate
`Runtime/DomportCore.xcframework` in that copy and builds the app with the
`DOMPORT_RUNTIME` Swift compilation condition. For a standalone build, pass the
script a fresh absolute output path ending in `DomportCore.xcframework` and
optionally `release`. Keep generated archives outside the checkout. The ordinary
package can still run the provisional P04 contract tests without a Rust build.

The SDK owns a single document thread per surface. A load may be submitted before
the first viewport. The thread reads the actual JS width observation, copies and
releases each C lease, then posts the immutable batch to UIKit. An ACK follows
atomic application. Closing a view requests shutdown without blocking UIKit.

Each app case starts from a fresh installation. The runner checks the installed
JS, native symbols, device identity, XCTest result bundles, native hierarchy,
screenshot samples, object identity, tap coordinates and real VM observations.
A CADisplayLink callback asks the document thread to flush at the next frame.
A reload delivers the original captured tap to the new generation to verify stale
input rejection. The runner retains raw evidence in the supplied directory and
deletes only the simulator it created.

Only a host-selected, bundled test app can use `loadTrustedTestApp`. Its identity,
installed methods, policy and permission checks come from the host. HTML and
ordinary scripts have no native grants. Call `refreshAccess` on a policy change
and `dispose` when closing the surface. The SDK tests use the actual P13 bytes,
P08 registry and a controlled completion queue to verify revocation and delayed
replies. Testing the OS haptic provider and assessing physical vibration are
separate checks.
