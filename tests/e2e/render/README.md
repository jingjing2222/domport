# P14 native render comparison

Use a dedicated test emulator. The Android run removes the test package `dev.domport.playground` before and after each install. The iOS run creates its own disposable simulator. Install the toolchains and runners pinned by P00. Run from the repository root with a clean checkout and new output directories outside the checkout.

```sh
set -eu
sha="$(git rev-parse HEAD)"
out="$(mktemp -d)"
node tests/e2e/render/run.mjs --stage integration --platform ios --sha "$sha" --out "$out/ios"
node tests/e2e/render/run.mjs --stage integration --platform android --sha "$sha" --out "$out/android"
node tests/e2e/render/run.mjs --ios "$out/ios" --android "$out/android" --sha "$sha" --out "$out/comparison.json"
```

Both builds use the actual base application, QuickJS, the document engine, and the native decoder. The staged application copies the exact transaction bytes to its private container. This observation is absent from SDK builds. The fixed script comes from P00. The second script uses a red 173 CSS pixel view that changes to blue at 241 CSS pixels. The suite compares the installed asset bytes, native object identity, synchronous read order, tap count, acknowledgments, idle frames, reload, old input rejection, closure and disposal. It measures the full PNG independently of the recorded tree, including the width, height and position of the filled rectangle. It checks the cleared screen after disposal.

A separate mobile executable links the same locked Rust workspace and drives the real ABI, document and QuickJS. It runs the same two scripts through `dp_flush`, `dp_flush_with_typography` and `dp_flush_with_language`. The native adapters must emit the complete DPM3 transactions from the third run. The two scripts have no text, so every byte after the format tag must also match the legacy run. It checks the three P00 wire fixtures, delayed and duplicate acknowledgments, stale input, retry from a rejected revision, insertion and movement without recreation, destruction, identity through garbage collection, listener deduplication, failed replacement and revocation. Its temporary manifest adds an example target and leaves the checkout untouched.

Each platform produces its own P06 proof and independently rejects altered evidence sets including a format downgrade and a corrupted opcode. Both the single-platform run and the paired comparison reconstruct the report from the recorded command and the native files. The replay checks the SHA, stage, command arguments, both sets of captures, the references for every frame and the exact events assigned to each criterion. The paired comparison also matches both scripts and all six native transactions across platforms. The native adapters allocate surface identifiers differently. The suite first checks every captured surface ID against its event stream and then substitutes the P00 surface ID for binary comparison. It preserves all other bytes. Pixel dimensions remain device-specific and are independently checked against the recorded display density.
