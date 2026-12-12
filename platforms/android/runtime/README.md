# Android runtime

`DomportView.attach(NativeRuntime())` installs the Rust document host. Load a
`LocalDocument` with HTML bytes and a base URI. The test-script entry is for
bundled fixtures. A normal HTML load does not install extension globals.
Only a trusted host may call `loadTrustedExtensionScript`. Never build its
configuration from a manifest, an intent or a network response.

The surface owns one HandlerThread. JNI copies inputs before entering JS.
A direct read-only mount buffer crosses to the main looper with a release
token. A successful commit receives one ACK, including when an observer
subsequently throws. Input includes the surface, generation and last applied
revision. A frame observation is emitted after traversal only if a second
native flush is empty and no later batch has been issued.

A host can supply a DomportExtensions provider. The document thread drains
the typed native queue, keeps each grant private and posts deliveries to the
UI. The provider must recheck the current OS permission just before use.
Call changeAccess on the main thread on revocation. It invalidates queued
delivery and cancels affected work. A provider may complete on any thread.
Close and replacement invalidate pending callbacks. There is no URL entry
into this trusted test interface.

Use the SDK, NDK, JDK and Rust targets in the runner manifest. Select an
isolated emulator with ANDROID_SERIAL and pass a new absolute output path.

```sh
node platforms/android/runtimeTests/run.mjs --platform android --stage integration \
  --sha "$(git rev-parse HEAD)" --out "$out"
```

The runner builds and installs the normal app three times. It checks a
second geometry and color input and an injected post-commit observer
exception, as well as the shared base script. A separate test APK runs the
shared extension bundle against a controlled provider to verify ordering,
revocation, cancelled and duplicate replies, and ordinary-script isolation.
This tests delivery mechanics only. The generated provider and physical
haptic checks have their own evidence.
