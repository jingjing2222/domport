# Matched mobile scene measurements

The caller supplies a fresh working directory for each cell and a private assets directory. Run all trials in order. A launch failure, wrong input, incomplete capture or host mismatch remains in the record. Never resample a failed trial into a passing cell. A rehearsal is a development result.

## Driver interface

Each platform exports three functions from its index module. Replace OS with IOS or Android.

* `viewportOS({out,sha,platform,stage,physical})` discovers the real safe area prior to preparing content. Return `{width,height,scale}` with each CSS dimension rounded down. Use the same rectangle for all peers and retain the original bounds and any remainder. Device identifiers stay private.
* `runOS({out,sha,platform,stage,physical,assets,schedule,viewport,onTrial})` consumes one cell. Await `onTrial(row)` for every original row as soon as available. Return `{binary,archive,count,sources}` with the release host and runtime SHA-256 values and a `{path,sha256}` reference to the raw capture or its index, relative to this cell's output directory.
* `verifyOS({out,record,rows,schedule})` reopens the native capture indexed by `record.sources` and requires the same rows. Return an array. Only verified OS process samples can complete originally unavailable child measurements. No network, attached device, host rebuild or mutable state is required for verification.

Each schedule has `protocol:1, sha, platform, stage, physical, viewport, cell, warmups, samples, trials`. Trial fields are `index, cell, round, warmup, host, scene, key, source, network, cache, hz, payloadSHA256` plus `site` for WordPress. Indices are globally unique. Iterate the supplied array, whose first index can be nonzero. Host values are `native`, `webview` and `domport`. Cold and warm treatments are `cold-reset` and `warm-primed`. Use a fresh profile per trial. For warm trials first load the identical entry, observe body, await readiness, then retire the priming view and reuse its profile. Measure idle memory after priming. Measure release ARM64 builds without a debugger. No global changes to display, keyboard, access, certificate or device settings are permitted.

## Inputs

Read `assets/views.json` by `trial.key`. Its value contains `view` and `payloadSHA256`. Follow [the web peer protocol](../web/README.md) for `source=web`. Collect the entire finish reply in `row.server`. Prime streaming content with its own body signal. Release a held tail on the observed first body and wait for the rest of the document before touching the control. A press on React or Vue initiates one asynchronous POST with body `1`. Native controls contact the same action URL. The display does not wait for this API. Report separate start and end times for the actual request where observed.

For `source=local`, read exactly `assets/local/<scene>.html`. Verify its SHA-256. Load the unmodified bytes in Domport or the system browser at base `https://sample.test/`. No remote source or network dependency exists. Set `server` to null. Native peers use the same view descriptors as the web scenes. The view defines `viewport,body,tap,before,after,fonts`. Marker fields are `selector,rect,text,color,background`. Frames contain paint-ordered `items` and a `marker`. Rectangles are [left,top,width,height] in CSS pixels, colors use #rrggbbaa. Use the full scene, including all visible items. Every local scene responds to a tap at the center of `view.tap.rect`. For `scroll-200ms` additionally execute the native scroll probe specified below after measuring that tap.

## Raw row

Store nanoseconds as decimal strings on one monotonic OS timebase. Preserve interval bounds when pixels are sampled. Keep each application observation independent of the manifest. Validate the visible pixels, content, geometry, font identities and OS input against their expected values. Preserve original measurement data or mark the measurement unavailable. In particular, a predicted rectangle, engine callback or requested frame period cannot serve as a presentation timestamp.

* `trial,sha,status` identify the complete supplied trial, exact commit and PASS or FAIL. Failed entries include `reason` and all partial observations. Include `payloadSHA256` from the observed entry, `cleanProfile` boolean and `primed` null or `{complete:true,body,end}` with primer times before measured entry.
* `environment` follows the startup protocol. Require `viewport:[width,height],scale,textScale,fonts,thermal,power,webview` and iOS `webKitExecutable`. Fonts are the sorted SHA-256 digests of the actual font files, including each used system font. An unobservable font must be reported. Record the observed viewport, insets and scale separately from the configured values.
* `clock` contains `entry,body,input,inputDispatch,response,settled,settledEnd,apiWait,periods,expectedPeriods`. The first two are entry and first presented meaningful content. Input is the OS event timestamp, dispatch is its receipt in the activity or application. Response is the first presented changed marker. Record per-frame measured and expected periods through settlement. Report `apiWait` as the portion of the critical path, zero for the present nonblocking fixtures. Record API activity separately as available. Never subtract waits.
* `display` contains `method,quantized,before,after`. Each observed marker contains `rect,text,background,color,earliestNs,sampleStartNs,latestNs,samples`. Earliest is the conservative lower bound after the previous negative sample, latest is the observation time and matches the respective body or response clock. Use the actual marker rect and visible text or color. For text-only changes use an actual pixel change in the marker as well as the label. Include `pixelSHA256` for the sampled region of each marker. Store `tap` separately on the row as `{x,y}` in the common viewport. For unchanged-looking markers, provide the baseline and changed hashes for the same region in `display.change={before,after}`.
* `memory` follows the startup format with `metric,idle,settled`. Include attributable child processes. Begin settlement at five seconds after body. Keep the original observations and the full collection interval, including late samples. Record `unavailable` as an array of explanations. Keep `jank,lostInput` as observed integer counts.
* `server` is the web peer receipt or null. `stages` stores measured, named intervals as `{name,start,end}` records. Record entry, input and response-visible boundaries. Keep loader, parse, style, layout, evaluation and mount intervals whenever the host exposes them. `counters` includes `presentedFrames` and `mounts` where observed. The separate release engine probe supplies pass counts for copies, allocations, layout visits, binding calls and framework commits. Do not guess missing observations.
* For `scroll-200ms`, after the first tap and visible reply, use the W07 native mechanism to exercise scrolling during blocked JS. Record the overlapping interval as `scroll={start,end,frames,offsetBefore,offsetAfter}` in nanoseconds and CSS px. Compare motion on the same scrollable scene. Native peers keep the UI available throughout the same interval. Retain the W07 blocked-script receipt separately.

An unavailable measurement blocks acceptance. A device that fails a case retains the failure and all collected measurements. Among the 13 performance workloads the startup suite provides ready-local and URL. These cells cover the six local scenes, two framework scenes, MPA, streaming and all six WordPress variants. Each physical series has five warmups and 100 measured rounds under the frozen rotation and refresh settings.

## Recording and verification

Start in a clean checkout with the pinned build tools, local HTTPS sites, lockfile dependencies and both reference browsers available. Use a fresh absolute output directory. The physical target selection and signing configuration are shared with the interaction runner. This example runs all 32 rehearsal cells on the isolated Android emulator. An iOS rehearsal uses the same command with the iOS platform.

```sh
sha=$(git rev-parse HEAD)
out=$(mktemp -d)/scenes
node tests/performance/scenes/run.mjs --stage integration --sha "$sha" --platform android --out "$out"
node tests/performance/scenes/run.mjs --review --stage integration --sha "$sha" --platform android --out "$out"
```

For a measured run select the corresponding physical platform, exact SHA, stage and output path. The w13, candidate and main stages always require a handset. Use the same arguments for offline review, adding `--review`. Rehearsals never issue an acceptance pass. Exit code 2 means a measurement or acceptance prerequisite was unavailable. Exit code 1 includes a failed measurement, loss to a baseline or inconsistent evidence.

If capture stops after any attempt to record a trial in a cell, `incomplete.json` retains a `partial` receipt. It records the cell, calibration flag, expected and observed counts, failed rows, UTF-8 byte count and SHA-256 of the rows as delivered, including each final newline. `verified` indicates whether the retained journal matched that prefix and its scheduled trials. A rejected first row leaves a count of zero and an unverified receipt. A failed row, mismatched file or earlier failed cell keeps the run failed even when the device becomes unavailable. The partial cell contributes no completed cell or performance credit. Preserve it and start a new run in a fresh directory.

Read the per-cell trial journals together with the original native sources. Each cell has a separate plan, host and runtime digests, and a computed analysis. The final receipt binds the source index and the report. Offline review rechecks the pinned workload order, device, observed viewport, reference engines, response graphs, private server identities, file digests, all native records, warmups, controls, and quantile intervals. It needs no connected device. Each TLS identity belongs to one web cell and its private key never enters the report.

A failed cell remains in the report. An interrupted run keeps the completed records and all received rows in its output directory. Preserve that directory for diagnosis. Use a fresh directory and a complete new run if the build or measured series changes. Do not splice rows or repeat selected trials to obtain a pass.

## Device reference pass

Before measuring a web input, the runner opens it once in a fresh cold system WebView on the same device. An unmeasured calibration batch covers the ten keys in order. Each script reads the actual marker, visible text, font use, image identities, and measured boxes. The verifier binds these observations to the desktop content, requested resources, device identity, viewport and system WebView version before accepting a device-specific view template.

The capture archive retains the native rows, script digests, peer identity and template hashes for independent review. Each measured cell has a new server identity. It reads those verified templates with the same payload and request schedule. No measured cell contains the calibration scripts. Reusing a peer, substituting a view, or changing the measured environment invalidates the comparison. The calibration observations remain outside both warmup and measured samples.

## Physical warmup diagnostics

Use `--stage integration --physical --warmups-only` with the explicit device selection and a fresh output directory to check deployment and measurement before the long comparison. The driver runs the same calibration, then the first warmup round for all 64 cells. It preserves global indices and all three hosts. The 192 observations have zero measured samples. Missing measurements and functional failures stay in the archive.

The separate `warmups.json` index and `warmup-analysis.json` report cannot satisfy the acceptance reader. A complete diagnostic exits with code 2 and reports BLOCKED because there are no percentile results. A functional failure exits with code 1. For a full campaign use a different directory and run every warmup and measured round from the beginning.
