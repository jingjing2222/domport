# Live sites and deterministic replay

The S06 runner uses the pinned ARM64 macOS Chromium and WebKit binaries. It checks the requested mobile target's provisioning and records that separately. S07 compares OS WebViews. S08 must supply actual Domport native acceptance and extension isolation on both targets.

The private gateway advertises five seconds of HTTP keep-alive. On the pinned Node runtime it waits another 35 seconds before closing an idle socket, so the mobile client's 30-second pool can retire it first. This applies equally to live and replay traffic on both platforms. It changes neither the upstream request timeout nor the replay schedule. The gateway closes all remaining connections at teardown.

From the repository root with the pinned Node, Playwright browsers, Docker Compose on a Linux Docker daemon, OpenSSL, curl and tar available, run the following commands. Use a dedicated emulator serial for the Android invocation.

```sh
node --test tests/sites/wordpress/site.test.mjs
out=$(mktemp -d)
node tests/sites/wordpress/run.mjs --stage integration --platform ios --sha "$(git rev-parse HEAD)" --out "$out/ios"
node tests/sites/wordpress/run.mjs --stage integration --platform android --sha "$(git rev-parse HEAD)" --out "$out/android"
```

The first invocation downloads the WordPress release and both theme archives over HTTPS and checks the frozen SHA-256 digests in the site matrix. Set `DOMPORT_SITE_CACHE` to reuse a local verified cache. After reviewing an intentional fixture or configuration change, run `node tests/sites/wordpress/assets.mjs --write-lock` and review the resulting digest diff before rerunning. Each deployment verifies every core file under wp-admin and wp-includes against the release archive, extracts the exact two theme packages and uses one theme without patching it. The server uses a unique Compose project, bounded tmpfs, a private database network, random credentials and a short-lived CA. Every case removes its own containers and volumes on exit.

## Integration interface

Import `cases`, `withSite` and `withAndroidOrigin` from `site.mjs`. Case keys combine `classic` or `block` with `root`, `blog` or `split`. Public and installation paths are separate. Read the actual emitted links, form actions, tags, import map and inline settings. The site has ordinary full-page navigation and no partial-navigation plugin.

```js
await withSite(key, async site => {
  await site.withAccount(async account => {
    const paired = await site.pair(async mode => {
      // Start a clean browser or host profile for each mode. Use site.url,
      // and scope the in-memory site.ca PEM to this one origin.
      // Use the issued account.username and account.password only in login.
      // Call account.expire() after the second sign-in during live mode.
      return driveHost(site, account, mode)
    })
    // Keep only redacted observations. The replay tape has been discarded.
    return paired
  })
  site.reset()
})
```

On Android wrap the call in `withAndroidOrigin(serial, [site.port], run)` to set and remove only that explicit loopback reverse rule. The helper refuses a physical device. The HTTPS client independently checks that an unrelated CA is rejected and verifies the generated chain and hostname on every upstream connection. Playwright lacks per-context CA installation. Its private context allows the short-lived certificate, prevents service workers and aborts any request outside the single fixture origin. Native clients must use strict origin-scoped trust.

The live gateway records original status, header fields, response bytes and fixed 16 KiB chunks spaced 2 ms apart. Replay has no network fallback. It checks method, URL, body, cookie order, authorization and nonce on every request. After each sign-in and sign-out, the reference browser waits for the module graph and checks the declared modulepreloads in its current cookie jar using uncached, same-origin GETs. Those checks do not count as page asset loads. Repeated immutable preload reads may use the same captured response only within that session, with matching validators and identical bytes. Each paired run discards the raw tape, including cookies, credentials and nonces. Persisted evidence includes redacted original head/footer output, original hashes, response schedules, paths without query values, redirects, cookie paths and comparisons of session changes. Each browser uses a newly created subscriber and independently reset seed data. A second complete run must retain the content hash. No ephemeral identifier or credential contributes to the fixture lock.

The plugin provides the `#recent-walks` list, `#read-details` fragment, `#find-walk` search, `#send-note` form, `#steps` output and `#take-step` button, `#sign-in` and `#sign-out` links, `#reader` session status and `#rest` and `#ajax` buttons. Both themes render the same two posts. The counter uses the core Interactivity API, import map and the actual server-rendered block state. The button is disabled until its block initialization callback runs. Wait for the enabled state before tapping and check the action log alongside the visible count.

Field Notes registers the WordPress navigation module as a static dependency of its counter. Both stores must be available before the Interactivity runtime hydrates either block. On each block theme deployment the browser also gets two isolated visits. Each visit holds one module until the other response finishes, checks that the counter cannot activate early, then releases the held response and requires exactly one increment. The normal live and replay visits run separately with no artificial delay. Exceptions fail the run. Diagnostics retain only a known script name, location and error category.

The independent `../plain/site.mjs` server has a JS-free multipage site and a held streaming response. Capture an actual visible frame before invoking `stream.release()`. The reference runner checks the marker color in composited screenshots before EOF in both browsers.

## Hosted development probes

`node tests/sites/wordpress/hosted.mjs --stage integration --platform "$platform" --sha "$(git rev-parse HEAD)" --out "$fresh"` uses a fresh absolute output directory. Both hosts run the fixture integrity tests and negative replay checks. On macOS the iOS job exercises the pinned desktop browsers on the ordinary multi-page site and verifies a visible pre-EOF frame. On Linux the Android job opens a real, isolated classic-root WordPress deployment and replays its HTML, posts and denied private REST requests. It also verifies account cleanup and a repeatable reset. These are service results. They carry `smoke: true, acceptance: false` and never claim to exercise the mobile product.

The dedicated `run.mjs` command remains the six-deployment browser verifier. It requires the pinned macOS arm64 browser builds, Docker Compose, both theme archives and the WordPress distribution. Use S08 for actual mobile navigation.
