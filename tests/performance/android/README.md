# Android matched scene driver

The campaign runner calls `viewportAndroid`, `runAndroid` and `verifyAndroid` from [index.mjs](index.mjs). It supplies the [shared schedule](../scenes/schedule.mjs), [scene inputs](../scenes/PROTOCOL.md) and a new directory for each cell.

## Isolation

The physical path uses the common handset identity and installation checks. It requires the exact revision selected for the run and the pinned handset, display and Android build. Only an explicit integration rehearsal can use a pinned ARM64 emulator. An optional `beforeLaunch` callback in a rehearsal releases the prepared APK when the emulator is free. The driver checks the revision again after the callback.

A standalone viewport probe observes visible system and cutout insets, density, full bounds and the actual content rectangle. It rounds CSS dimensions down and rounds the resulting physical edges inward so WebView cannot round a partial pixel up to an extra CSS pixel. Each trial records the spare pixels and checks both the root and the mounted actor against those bounds. The host can request a refresh rate on its own window. It never changes global display, font, permission or certificate settings.

The Release APK uses a fresh application ID, an ephemeral private sandbox and a per-launcher nonce. The app requires a signed non-debuggable build. The Android front end checks the package, ARM64 library, signature, shell profiling attribute and all staged file hashes. Only a private loopback root from the prepared web assets can grant extra TLS trust. The native server and test CA require the explicit performance build option. The APK, nonce, captured response bodies and keys stay out of the retained evidence.

## Observations

For web scenes the private benchmark copies the SDK sources into the disposable build directory. Only this copy can ask the document queue for the acknowledged marker and its label IDs. An outstanding mount, a changed revision or a replaced document invalidates the observation. The ordinary SDK and its production binary expose no scene observer.

The driver measures each mapped widget's actual bounds, text and color. Every visible owner label, generated list marker and nested document label needs its own window pixel sample. The container's text excludes generated labels and embedded documents. The verifier checks these separately against the authenticated calibration inventory. A stale presentation, missing child or mismatched foreground fails validation.

The separate calibration pass launches each remote scene once in a fresh system WebView. It archives the visible hierarchy, tap rectangle, display bounds, platform and font observations, and the digest of each executed collector. The streaming collector runs before release of the tail. The observed control location drives the real device tap. Collector source code stays in the private calibration APK. The release builder checks that measured APKs contain no collector file. Calibration rows cannot be reused as performance samples.

For local documents the WebView disables network loads. The browser may request an implicit site icon. Only an exact same-origin GET of an uncaptured `/favicon.ico` receives an empty in-process 204 response. The trial records the count separately. Captured icon routes use the regular replay server.

Each row starts a new process and a clean profile. A warm row completes the same page once, releases its priming view and retains that profile. Actual presentation comes from Window PixelCopy. Label, geometry and color observations use Android widgets or a read-only WebView inspection. Body and tap response each retain their sampling interval. The driver scans solid color edges and compares the same physical region on either side of a tap. When a solid box shrinks, it includes the previous bounds. The nine-image case retains individual visible image crops by digest.

The launcher injects input only after verifying the foreground process, display and component. The activity records both touch contacts and their dispatch times. A swipe records a stream of PixelCopy strip hashes during the measured blocking interval. The standalone native control remains responsive without a script. The browser records its clock mapping and the Domport observer measures the actual synchronous pointer call.

Each host requests the scheduled cadence on its own window using a supported mode at the current display resolution. On API 35 and up the window disables touch boost and balanced frame-rate power savings, and the root requests the same rate. These hints do not change global settings. The verifier independently checks actual frame times and the OS-reported period. A variable cadence remains unmatched, even when a display mode was requested successfully.

Completed window frame metrics are separate from display callback periods. Native text runs use the paints on the displayed controls. Android WebView keeps renderer glyph objects private, so the browser records its actual CSS, font availability, advances and pixels alongside an explicitly identified Android shaping comparison. Per-font evidence includes the bytes used by Android and both compressed and decoded web-font hashes. The host defers hashing until after settled memory collection.

For each visible browser text run the driver records a detached canvas alpha mask digest and independently renders the text with Android paints at the same CSS size and baseline. It retains the Android candidate file digests, hinting modes, linear text settings, variation settings, advances and mask digests. Direct attribution requires nonempty ink, identical masks and advances within 1/64 CSS pixel for one file set that also agrees with Android shaping.

Canvas rasterization can differ between Chromium and Android even when glyph advances agree. The native comparison remains in the row. After all input, display and memory samples have finished, a separate offline WebView can try the same text with the exact font bytes selected by Android. It validates each digest and selects the measured collection index. The driver requires an exact match to the original browser mask, text, effective size, weight and italic setting plus the same advance check. Resizing each candidate face independently must change the mask, which excludes fonts that the browser silently ignored. The renderer has no native bridge and can request only the measured font bytes. Its page and font bytes remain private to the process. The offline verifier rechecks every binding. Missing observations or unresolved file identities prevent acceptance.

PSS includes the app and its bound renderer children. The process identities must match immediately before and after measurement. Only randomized labels for those bindings are retained. Missing or changing membership prevents a complete measurement. The private control channel records input and OS observations independently of the app's report.

The driver retains failed rows and calls the supplied observer in schedule order. The offline verifier reopens the raw capture and checks its digest, schedule, clocks, frames, contacts, application observations and independent OS evidence. The shared verifier compares peer geometry, glyph sources, network behavior and performance thresholds.

Run the offline corruption and device admission tests with `node --test tests/performance/android/index.test.mjs`.

CSS family priority is significant. A Korean locale can resolve generic sans-serif through a different system font than system-ui and Arial. In that locale the harness asks the platform to shape a Hangul syllable and takes the resulting Korean font as a candidate. It still requires an exact browser raster and measured advance. A candidate name, a matching width or a successful lookup alone cannot bind a run. Replay preserves the selected collection face and advertises the observed weight of a static system font to retain synthetic bold. The archived descriptor is cross-checked against the native axes. Unresolved fallback runs leave the comparison incomplete.
