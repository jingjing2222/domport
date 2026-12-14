# Trusted test-app extensions

The [C header](domport_extensions.h) extends [Domport ABI v1](../../../../contracts/include/domport.h). Include both header directories in each native project. Rust uses bindgen on the same headers and type-checks each exported signature. The initial operations are selection feedback and two test-only probes. They take no arguments.

1. On the UI thread, snapshot the actual generated registry. Include a registration only when a handler is installed. Bind the app identity, canonical HTTPS origin, account and access to that host decision. Check OS authorization separately. Set `allow_test_probes` only for a test app.
2. On the document thread, call `dp_load_extension_script` with the trusted [app](../../../../examples/web/assets/extensions/app.js), [requirements](../../../../examples/web/assets/extensions/domport.requires.json) and host configuration. A required compatibility failure returns `DP_INCOMPATIBLE` before JS runs and keeps the old document active. Ordinary URLs, child frames and general script entries never use this function.
3. After a load, tap or reply, drain `dp_extension_next` until `DP_EMPTY`. Dispatch each call independently from rendering. Pass the complete call to the UI queue. Immediately before invoking the generated UI method, check the active document, host policy and current OS permission again. Drop obsolete UI work. Neither thread waits for the other.
4. Send the exact call back to the document thread with `dp_extension_complete` or `dp_extension_cancel`. Success carries an empty buffer for haptics and UTF-8 for a probe. Failure carries a stable ASCII code, for example `haptics.failed`. All other results have an empty payload. Ignore replies marked `DP_STALE` or `DP_CLOSED`. A completed request cannot execute again.
5. Call `dp_extension_access` for access changes. Denial revokes queued work and in-flight replies, then settles pending requests if the document is still active. Replacement and close release all grants and callbacks. A side effect already performed by the OS may remain in effect.

The runtime binds generated methods inside a fresh QuickJS function scope. No new named grants are installed on the global object. Its resolver table lives inside QuickJS. The Rust registry holds only Rust values and a weak reference to the VM. At most 1,024 requests may be outstanding per document. Additional requests resolve with `domport.busy`.

## Verification

Run from the repository root.

```sh
node crates/domport-runtime/tests/extensions/bundle.mjs --check
cargo test --locked -p domport-runtime --test extensions
cargo test --locked -p domport-ffi extensions
crates/domport-ffi/src/extensions/mobile.sh
```

The mobile check uses a booted iOS simulator (`DOMPORT_SIMULATOR`), an arm64 Android emulator (`ANDROID_SERIAL`), Xcode and the Android NDK compiler (`CC_aarch64_linux_android`). It links both Apple slices and runs a C caller on the simulator and emulator. It verifies the real DOM and JS results by reading the mount buffers after a tap. The caller supplies test replies. Platform handler tests and physical haptic observation are separate checks.
