# UIKit, WebKit and Domport scene measurements

Use the [matched-scene protocol](../../scenes/PROTOCOL.md). The platform
entry points are `viewportIOS`, `runIOS` and `verifyIOS`. The viewport probe
and each cell run as distinct Release apps with an isolated test runner.
The renderer uses the locked arm64 archive with the benchmark HTTPS peer.
The disposable SDK copy also brackets its actual pointer dispatch so a
blocked script can be correlated with independently observed scrolling.
The application and dependency bytes remain unmodified.

The iOS driver uses the [startup runner](../../../bench-startup/ios/README.md)
for process-scoped deployment, screenshot timing, private input staging and
the opt-in Instruments capture. Keep all provisioning state local. The
requested physical session needs the frozen device and a profile for the
temporary app and UI runner. A simulator, an unsigned build and local
validation fixtures are development results only.

For each cell the app keeps the complete ordered trial list, including its
original global indices. Warm cases create a separate document first,
measure its first marker, await readiness and retire the view before
reusing the private profile. Cold trials use a new application-owned
directory or a nonpersistent WebKit data store. The host releases the
streaming tail after observing the first marker. The native controls draw
the complete prepared scene and perform the actual asynchronous button
request. All entry requests, document failures and indicator delays remain
in the results.

Device calibration uses a separate cold WebView app. Its private inputs
include one expression per required phase of each web scene. It retains
the original frames, observes the actual marker through the display and
exercises the calibrated target with a tap. Replayed screenshots and taps
are checked against those frames. Only this calibration app receives the
expressions. Native, Domport and measured WebView runs exclude them.

The XCUITest runner lives outside the application. It samples the marker
reported by the live peer and records the lower and upper exposure bounds.
Tap and drag use real UI coordinates in the measured, inset safe area.
For a same-color shrink the runner compares the union of the two rectangles
on both sides of the input. It also checks the solid panel edges at device
scale. Raw screenshots, page text outside the public markers and website
credentials stay out of the result directory.

Visible UIKit runs are shaped with CoreText and attributed to font file
hashes. For WebKit, the driver asks the browser to rasterize each visible
run with its computed face. It compares the measured advance and alpha
mask with CoreText, retaining the candidate names and file digests.
A missing, ambiguous or mismatched file remains explicitly unverified.
Canvas pixels and fallback candidate strings are used only in process.
When a web font is loaded, both its original and decoded hashes are kept.

Every row is copied from the sandbox before calling the shared collector.
The source index binds those immutable bytes to the build, cell and observed
viewport. Replay checks each copy and the timing and identity evidence,
then recomputes optional child-process attribution. A failed row retains
its partial observations. The driver never declares a performance pass.

Run the offline corruption and unavailability checks with

```sh
node --test tests/performance/ios/scenes/index.test.mjs tests/performance/ios/instruments.test.mjs
```
