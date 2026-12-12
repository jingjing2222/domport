# Android extension verification

Run the P12 Android task on a pinned AVD with Android SDK, NDK, JDK 17 and the
Rust target configured. Set ANDROID_SERIAL to the dedicated emulator and OUT
to a new absolute output directory.

```sh
node scripts/ci/run.mjs task --id P12 --platform android --sha "$(git rev-parse HEAD)" --out "$OUT"
```

The first activity submits native requests directly to the generated Kotlin
registry. It records real View.performHapticFeedback calls and return values,
controlled failure classifications, cancellation and the methods registered in
the APK. A separate contract test supplies those observed methods to HostDouble.
The release class inventory must exclude the concrete test probe.

The second activity runs the P13 bundle through the Rust runtime and JNI. It
drives the mounted Android Button on a fresh surface for each of ten scenarios.
The host retains selected replies only after the provider has run so that it
can offer duplicates after revocation and replacement. The verifier checks the
packaged inputs, emulator image, real results and button labels, rejected
requirements, stale taps, shutdown, and ordered trace before writing proof.json.
The Android test package is removed at the end of the run. Perceived physical
feedback requires a separate hardware observation.
