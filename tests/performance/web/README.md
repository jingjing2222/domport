# Matched web scenes

`prepareWeb({ out, sha, stage, platform, viewport })` prepares two production
framework builds, two document navigations and six independently seeded
WordPress deployments. It does not measure or certify a physical trial.
`platform` is `ios` or `android`. The viewport is the common safe-area CSS
rectangle `{ width, height, scale }`, using whole width and height in CSS
pixels and the actual device scale. Capture the device's exact font files,
display scale, text settings and effective viewport on each peer.

Preparation uses the pinned macOS arm64 Playwright engines, locked npm
packages, OpenSSL, Docker and S06 images and site inputs. WebKit supplies
the iOS control layout and Chromium the Android control layout. These
descriptors are preparation inputs. Actual physical WebView and native
renderer observations, including field and text bounds, colors, image and
font hashes, must match. A reference layout cannot substitute for a device.

## Private installation

The returned `assets` directory contains `web.json`, `ca.pem`, `views.json`
and `blobs/<sha256>`. Copy it only into the test application sandbox on the
selected device. Call `dispose()` in `finally` after the device has its copy.
Erase the device copy after the run. No raw response bodies, nonce-bearing
HTML, leaf key, HTTP header values or query values belong in reports.
`out/web-scenes.json` is the separate descriptor for the evidence archive.
The TLS origin uses the captured loopback port. A collision blocks the trial.
The test-only CA applies exclusively to this run. The private leaf expires
after one day. Before each cell call `renewWebIdentity({ assets, manifest })`
on the original preparation. Install the returned private copy. It has
identical payload and view digests, a fresh leaf and CA, and its own
`dispose()` handle. Archive `identity` with the cell, dispose that copy
afterward and retain the original only until all cells are prepared. There
is no network or HTTP fallback.

Read `scenes[trial.scene]` or `scenes['wordpress/' + trial.site]` from the
public manifest. On-device `views.json` contains the same map. Each `view`
describes its `viewport`, `body` marker, `tap` marker and `before` and `after`
frames. Streaming adds `first` before the gate opens. Each frame includes
`items` in paint order for the visible document and nested weather frame,
with kind `box`, `text` or `image`, CSS `rect` as [x, y, width, height],
foreground `color` and `background` as #rrggbbaa, borders in TRBL order,
direction, alignment, font family, size, weight, italic and line heights.
Each visible item and its complete inventory entry include `frameDepth`
(zero for the main document) and `owner`. Only the main marker's box
carries `ownerRoot: true`. Text counts toward the marker's inner text when
`owner` is true. Generated list numbers carry `marker: true` and
`owner: false`. Both these labels and the child document's own text remain
part of the independently verified image and text inventory.
Image items name their digest. `fonts` contains the captured network font
digests. For system or fallback families use the actual OS font digests.
The peer must present content outside the tap area, with the same clipped
geometry, and perform the same single tap at the center of `view.tap.rect`.
Validate both marker text or pixels and presented change in `after.marker`.

## Shared payloads

* `react-tooltip` serves W06 `react-client` and `vue-hydration` serves
  `vue-hydrate`. The unmodified entry point imports its production module.
  The button changes from **Count 0** to **Count 1**. Its measured width
  shrinks and the tooltip moves and changes to **Step 1**. A dynamic import
  starts a POST from the handler. The response echoes the single byte `1`.
  The native peer performs the same asynchronous POST to `actionURL` when
  tapped. Capture its actual timestamps. The tooltip never waits on this
  API. There is zero artificial API delay.
* `plain-mpa` uses S06 **Hill walks** and its **Ridge** link. Measure the
  next document through the visible paragraph **Follow the fence.**
* `streaming` preserves the S06 first chunk, **Clear skies • 맑음**, byte
  for byte. This performance composition appends the viewport declaration
  from **Hill walks** to the first flight, so WKWebView lays out the early
  content at device width. The two dated entries from the public S06
  **Field notes** seed follow that declaration. In calibration, the original
  short weather marker had layout coordinates but WKWebView presented a
  white screen until more content arrived. With the journal visible, the
  original green marker and its text paint before the tail is released.
  The second flight adds the same page’s Ridge link
  before the closing body tag. Its descriptor binds the original response,
  both original chunks, the seed bytes, each addition, the first flight
  and the final body
  to separate SHA-256 digests. All three hosts use the same composed bytes
  without runtime injection. The gate holds the tail until the first body
  pixels have been presented.
* `wordpress` uses the six S06 theme/layout combinations. Capture only the
  anonymous page and same-origin GET dependency graph, verifying every
  response against its live/replay pair. Preserve origin, response bytes,
  headers and ordered chunk boundaries. The server-rendered counter starts
  at **0**. Wait until WordPress Interactivity enables **Take one step**.
  Tap once and confirm **1**. No additional API request or delay belongs
  to this action. S08 supplies the independent live URL and login proofs.

## Device protocol

Enable only the FFI feature `web-scene` in the test application.
`dp_web_scene(request, dest, 262144)` takes NUL-terminated JSON and writes a
NUL-terminated result into a separate buffer. Require return code 0. Each
operation after initialization should include `index` to guard stale events.

1. Call `{"op":"init","assets":"/private/app/path","trial":{"index":1,"cell":0,"host":"webview","round":0,"warmup":true,"scene":"streaming","cache":"cold-reset","network":"tail-held","hz":60}}`
   before timing. Host values are `native`, `webview` and `domport`.
   WordPress adds `site`, for example `classic-blog`. Other scenes use
   `loopback`. Supply `sha`, `stage` and `platform` alongside `trial` and
   `trial.payloadSHA256` from the descriptor to guard installation identity.
   The response contains `url`, `ca`, `origin`, `scene`, `key`,
   `payloadSHA256`, `actionURL`, `apiDelayMs` and `waitsForAPI`.
2. Begin each trial with a clean profile. For `warm-primed`, load the same
   document once in this profile before timing. Send `bodyVisible` after
   that display and `primeComplete` after it settles. Do not tap the prime.
3. Start the measured entry with the same profile. Send
   `{"op":"bodyVisible","index":1}` on the first independently verified
   presented content. The server rejects this event on either web host
   until it has flushed the first body bytes of the current document.
   When the response is streamed, the event releases the tail. Wait for the
   page to become interactive, perform the physical tap and measure through
   the presented response. Native peers read the prepared frames without
   fetching a document and still mark content, prime and action events.
4. Wait for the interaction's requests and memory observation to settle.
   Call `{"op":"finish","index":1}` exactly once even on failure. Require
   `complete === true` and pass the result to
   `verifyWebTrial(scene, trial, trace)`. The server uses monotonic
   nanoseconds since initialization and records only digests, phase,
   request/flush stamps, gate order and byte counts. Use the physical
   host clock for end-to-end display metrics. No failed sample can be
   replaced or dropped.

## Rehearsal

From the repository root with P00 tools and dependencies installed, run

```sh
cargo test --locked -p domport-ffi --features web-scene web_scene::host -- --nocapture
DOMPORT_WEB_SCENE_WP=1 DOMPORT_WEB_SCENE_OS=ios cargo test --locked -p domport-ffi --features web-scene web_scene::host -- --nocapture
DOMPORT_WEB_SCENE_WP=1 DOMPORT_WEB_SCENE_OS=android cargo test --locked -p domport-ffi --features web-scene web_scene::host -- --nocapture
```

The first command exercises the framework and document controls, real
loopback TLS, streaming, stale events and altered traces. The explicit
WordPress flag adds Docker-backed deployments and all six dependency
graphs. These checks do not start without the feature. `rehearseWeb`
writes `web-rehearsal.json`, which cannot serve as a physical result.

## Calibrating the native peer

Keep the desktop descriptors and their digests as independent inputs. After
measuring the device bounds and before constructing the trial schedule, run
one separate calibration cell on the target WebView. Call
`installCalibration({assets, scenes})` on a private copy with its own TLS
identity. Retain only the returned per-phase expression hashes as recipes.
The file `calibration.json` contains private resource paths and belongs only
in that disposable app. A measured app must never contain this file.

Set `schedule.calibration` to true for the separate cell numbered zero.
It contains one cold WebView navigation per remote key, no local scenes,
no warmups and no performance samples. The stock WebView evaluates each
expression only on the corresponding loaded document. Null means the
requested state is not ready. An exception or expired deadline fails the
capture. Use the following sequence.

1. For streaming, capture `first` on the early document and wait for actual
   presentation before marking the body visible and releasing the gate.
2. Capture `before` on the loaded document. Confirm displayed content and
   use the observed `before.tap.rect` to make a real tap.
3. Capture `after` once the page has responded. Copy each returned frame
   unchanged into `row.calibration` under its phase and record the executed
   UTF-8 source hash under the same key in `row.calibrationScripts`.

The collector reads the rectangles of laid-out text and images, including
content below the fold and in same-origin frames. Browser line wrapping may
move an item across the viewport edge. The verifier compares complete text
and image inventories in document order, then requires each visible list
to equal the exact projection of its recorded rectangles against that
host’s viewport. A missing line, a hidden in-bounds link or an altered
offscreen image fails validation. Each trial uses the resulting fixed
device template together with its recorded font faces. The collector never
receives desktop geometry, changes the document or triggers input.

Archive the raw device evidence and
server receipts beside the original inputs. `verifyCalibration` checks every
phase and payload, then returns the device templates and their provenance.
Use these fixed templates for the entire series. `verifyCalibratedTrial`
requires the same device record, WebView version, font identities, viewport,
text scale and source payload. Check its returned hash against the canonical
serialized view in that trial. Recompute both checks from the archived inputs
during review. Reject a changed calibration, an observer in a measured row
or an incompatible input. Calibration never supplies a performance verdict.
