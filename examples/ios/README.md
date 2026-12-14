# UIKit contract replay

The playground is a provisional native host for P04. It reads the original three DPM1 buffers from the contracts directory. No JS, browser or fallback is involved. Open the shared DomportPlayground scheme to tap the blue view manually.

From the repository root, run the following with Xcode 26.6, the iOS 26.5 simulator runtime and the pinned Node toolchain. Choose a new evidence directory per run.

```sh
examples/ios/test-replay.sh "$(mktemp -d)/replay"
```

The script creates an isolated iPhone 17 Pro simulator, builds and runs the Swift package tests and drives the app with XCUITest. It deletes its simulator on exit. The output directory contains both result bundles, build logs, screenshots, accessibility hierarchies and the app's JSON trace. The verifier checks the tested Git HEAD, device build, input coordinates, fixture hashes, object identity through rotation and removal. The trace identifies the engine as `contract` and the adapter as `uikit`. Use a clean checkout for evidence.

## Integrating the document runtime

Create one `DomportView(surfaceId:runtime:extensions:)` per surface on the main actor. The host retains the runtime, so keep a weak reference back to the host. Queue document work off the main actor. A missing runtime throws an unsupported error on entry. A missing extension provider grants no capabilities.

Call `commit(generation:)` only after a document replacement commits. Deliver the borrowed DPM1 bytes on the main actor to `apply(_:)`. Return each native buffer once, independently of its acknowledgment. A successful call returns the applied revision. On failure report the actual mounted revision as discarded and request a fresh diff. A later committed batch can recreate a destroyed ID. The same transaction cannot recycle that ID.

The root view already exists as ID 1. Keep the native hierarchy under the host reserved for the adapter. The engine owns CSS geometry. Each managed child uses one point per CSS pixel, rounded at absolute physical edges. Capture taps in surface coordinates. A mount signal does not imply presentation. Supply `contentPresented(_:)` only after independent confirmation of visible document content. Call `dispose()` when the surface closes.

The package includes implementation directories as they land. Place the engine XCFramework under `platforms/ios/Runtime/DomportCore.xcframework`. The runtime and extension ports live in `platforms/ios/Host/RuntimePort.swift`. The provisional replay stays independent of real-runtime acceptance.
