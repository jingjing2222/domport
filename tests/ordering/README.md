# Differential loading probes

S07 exercises the pinned Chromium, desktop WebKit, iOS WKWebView and Android System WebView. These are comparison engines only. S08 owns direct URL evidence from Domport. Neither OS comparison app injects JavaScript or installs a bridge. The HTML server supplies all code, event markers and Resource Timing collectors.

Use the root workspace's pinned Node, pnpm, browser builds, SDKs and local environment. Select a dedicated booted iPhone 17 Pro simulator in `DOMPORT_SIMULATOR` and a dedicated emulator in `ANDROID_SERIAL`. The temporary app has a unique identifier. The test removes that app and only its own port mappings in teardown. The Android configuration permits cleartext only to the fixture loopback address. The separate HTTPS script endpoint intentionally presents an untrusted chain. No CA is added to the device.

```sh
node --test tests/ordering/ordering.test.mjs
results=$(mktemp -d)
node tests/ordering/run.mjs --stage integration --platform ios --sha "$(git rev-parse HEAD)" --out "$results/ios"
node tests/ordering/run.mjs --stage integration --platform android --sha "$(git rev-parse HEAD)" --out "$results/android"
```

Each per-engine trace separates requests and credentials, response completion or cancellation, event dispatch, observable resource discovery, client timing, style application and compositor frames. Server and screenshot timestamps use a common monotonic clock in nanoseconds. Browser observations use that document's own high-resolution clock in milliseconds. Compare orders within each domain. MutationObserver reports the time DOM discovery became observable. Speculative requests can start before that observation. A repeated failed CORS request is allowed only if every attempt remains credential-free and the blocked script never runs.

## Scenarios

- `fast` and `reverse-early` or `reverse-late` check a 123 CSS px box before the later sentinel, ignored inline defer, currentScript, classic script microtasks, two overlapping stylesheets, A then a module then B, async and async plus defer. The two reverse cases run in a same-origin frame with an already painted parent so a compositor snapshot is possible while the child has no renderable surface. Both the server and Resource Timing must show B before A and the second stylesheet before the first. Network timing varies independently of valid async scheduling.
- `stream` and `stream-gzip` send a list and the inline image signal first. The latter explicitly uses gzip SYNC_FLUSH. The server holds the tail until the unique image arrives and the driver has captured the actual marker pixels. A missing signal times out and destroys the stream. The performance target is distinct from mere access to the early DOM. The SSR body contains 32 rows. During development a much shorter body was observable to the parser while WKWebView kept its first screen blank.
- `dynamic` covers default async, ordered dynamic scripts, document.write, inert innerHTML and a detached Image. `modules` covers import maps, a cycle, dynamic reuse, an async module, top-level await and a failed dependency. Evaluation start and completion have independent assertions.
- `errors` exercises a missing file, incorrect MIME with nosniff, CSP, SRI, invalid TLS, exceptions, and anonymous versus credentialed foreign requests on different ports. `data` verifies a separate opaque data document. `cache` loads a warm document in the same profile and checks the script executes once in each generation from one HTTP response.
- `abort` replaces a page with a pending script. Require canceled transport or a recorded pagehide and a late completion after replacement. In both cases the new page must execute, the old script and timer must not report, and stale results must not appear. A TCP forwarder can finish draining a response even when browser execution was canceled.

The validator rechecks recorded events with async on either side of DOMContentLoaded. It also mutates a copy in ten ways to verify rejection of early visibility, ordering violations, duplicates, omissions, incorrect timing, stale identities and premature pixels. These checker tests are separate from collected browser observations.

## Consumer API

Import `withProbes` from `server.mjs`. Inside the callback call `server.start(scenario)` for a fresh `{ id, url, frameURL }`. Use `url` to test the document directly. The optional `frameURL` is the comparison driver's outer viewport for the two stylesheet holds. `server.document(id)` returns the first HTML body, headers and optional tail. The gzip case compresses those bytes on the wire. `server.capture(id)` returns a detached snapshot. `server.finish(id)` retires that navigation.

Use `server.wait(id, 'finish:second.css')` before observing CSS blocking and `server.release(id, 'css')` afterwards. For streams, wait for `request:ack.png` before the early screenshot, then `server.release(id, 'tail')`. The page contains an inline classic script that creates a one-pixel image with `src='ack.png'` and appends it while loading. A unique directory per navigation prevents stale signals. The fixture exposes `window.orderProbe` for engines that read events in process. Ordinary reference browsers POST the final report to `result`. The server exposes its three ephemeral ports, public test CA PEM and distinct origins. Do not trust the negative TLS endpoint when running the browser cases.

## Hosted development

`node tests/ordering/hosted.mjs --stage integration --platform "$platform" --sha "$(git rev-parse HEAD)" --out "$fresh"` runs the system WebView against six real HTTP scenarios and the ten trace rejection controls. Its output is marked as development smoke. On Android a hosted integration AVD must pass the common emulator, screen and density checks and identify its actual system WebView. The dedicated `run.mjs` command still requires the frozen system image and browser versions, all eleven cases and both desktop references.
