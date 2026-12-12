# Document lifecycle and presentation

The document owner admits only the active document and request pair. The HTML stream takes a prefix at a time, the scheduler runs one bounded task, and a rendering opportunity asks the live document for a mount batch. A native acknowledgement advances the revision. A missing body, pending parser-discovered render blockers or an in-flight revision prevent a new frame. A late image or font changes only the affected nodes. Each child has its own document policy, request graph, VM and native node namespace.

A committed cancellation discards the parser input and pending transfers, rejects outstanding fetch and dynamic import promises, and keeps the VM and last acknowledged scene available for input. It never publishes a synthetic load. A later `document.open()` replaces that realm and invalidates its old request, taps, acknowledgements and disposal callbacks.

## Restoration

The cached presentation API is opt-in. A surface may hold one previous complete, quiescent, explicitly cacheable HTTP GET page. Responses marked `no-store`, `no-cache` or `must-revalidate`, form submissions, cancelled loads, signed packages, retired policies and profile changes are excluded. Legacy hosts use normal history loads. Cached hosts pass the park and restore generations returned by `dp_remote_step_with_cache` to their native commit path.

A parked page dispatches persisted pagehide, suspends its VM, and pauses its document clock. Timer deadlines map back to the host’s monotonic clock when the page resumes. Restoration reuses the DOM, listeners, image handles, scoped fonts and native hierarchy. It applies any viewport changes before persisted pageshow, assigns a fresh presentation generation and patches the retained hierarchy. The new native navigation completes once without repeating DOMContentLoaded or load. A newer fragment change cancels a queued restoration. Old taps and acknowledgements are rejected even when their numeric view IDs match.

## Reproducing the checks

Run from the repository root with the locked workspace dependencies installed.

```sh
cargo test --locked -p domport-runtime --lib lifecycle::
cargo test --locked -p domport-runtime --test url-navigation
node scripts/ci/run.mjs task --id S05 --platform ios --sha "$(git rev-parse HEAD)" --out "$PWD/target/s05-ios"
node scripts/ci/run.mjs task --id S05 --platform android --sha "$(git rev-parse HEAD)" --out "$PWD/target/s05-android"
```

Use a new evidence directory each time. The Android runner expects the pinned emulator selected by `ANDROID_SERIAL`. It installs a dedicated probe APK and removes it and its loopback forwarding rule on exit. The iOS runner builds simulator and device slices, then launches a dedicated disposable simulator. The fixture uses an ephemeral local TLS root accepted only in the test build.

## Evidence

The HTTPS origin refuses duplicate requests and holds the HTML response, async script, image and web font on separate gates. A native button tap opens the HTML tail only after the server receives the early image request during loading. A second tap releases the delayed script and assets. The Android runner saves each screen and the actual view geometry. The iOS test attaches the native hierarchy and screenshots to its test result bundle.

The probes verify the sequence Before EOF, Interactive, Ready, Styled first and Restored. The second page's stylesheet remains blocked for at least 1.7 seconds after a parser-discovered image request. Its first visible button must already have the stylesheet's 123 by 63 CSS pixel frame. Back navigation must restore the original native objects and must make no second request for either HTML document. Each generation must have one native presentation timestamp. The Android debug probe adds one more tap. The destination immediately navigates Back while the test holds delivery on the main thread until both commits are queued, with a 2.5 second timeout. The probe observes the generation counter without writing it and requires the original button to change to Returned after both transitions.

The original three-glyph test font is reproducible with `fonts/generate.py`. Each I has a one-em advance. Android checks the exact four-glyph advance at 19 pixels and independently bounds the fractional screen result to one physical pixel per glyph. iOS checks the actual PostScript face. Both verify that the late face replaces the fallback in the existing native text view and survives restoration.
