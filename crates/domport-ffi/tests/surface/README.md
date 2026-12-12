# C surface verification

Use Rust with the three arm64 targets, libclang, Xcode and the Android NDK versions in the device matrix. Set the target-specific compiler and linker variables for Android. Set CC_aarch64_linux_android to the NDK aarch64-linux-android24-clang driver. Run from the repository root.

```sh
cargo test --locked -p domport-ffi
contracts/checks/abi.sh
crates/domport-ffi/tests/surface/mobile.sh
```

The last command requires a dedicated booted iOS simulator in DOMPORT_SIMULATOR and a dedicated running Android emulator in ANDROID_SERIAL. It links both iOS arm64 static libraries and loads the Android shared library. Both processes run the original script and compare the exact command bytes. The iOS device slice is linked only. Native view presentation and physical input require separate host evidence.

Use one document thread per handle and a unique surface ID in a host. Create, load and resize there. A successful load commits a new generation. A failed load leaves the previous generation current. Treat generation IDs as opaque, increasing values. A fresh script creates a standards-mode document. DP_HTML takes local bytes and an absolute base URL or an empty base. The embedded HTML loader can execute trusted inline classic scripts. Network and release sources have separate policy and scheduling entry points.

Flush after a turn or rendering opportunity. DP_EMPTY has no lease. On DP_OK, transfer the immutable batch to the UI and return the token exactly once, after its last read. Report an applied revision only after an atomic host transaction. On discard, report the revision still present on the host. The next diff will use that state. After replacement, reject queued batches and clicks that carry the previous generation. Release discarded buffers even if their document has already closed. Queued acknowledgments never substitute for a release.
