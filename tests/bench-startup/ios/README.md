# iOS startup acquisition

The startup driver imports `runIOS` from `index.mjs`. It expects a fresh
absolute output root, the staged benchmark assets, the checkout SHA, stage,
device class and an async onBatch callback. Each complete cell is validated,
saved under `ios/cell-N.json` and delivered to the callback in plan order.
The app journals individual trial rows before it commits a cell. On an
interrupted test the driver also saves the accessible prefix of that cell
as `ios/partial-N.json`. A missing or failed observation stays ineligible.

The build copies the SDK and app target into a private temporary workspace.
The target links the locked, optimized arm64 Rust archive with only the
benchmark and local test CA features enabled. The Release app and its
XCUITest runner have unique, isolated IDs. Use the shared
[physical device setup](../../e2e/full/devices/README.md) and a local signing
identity that covers both IDs. No profile creation, entitlement changes or
provisioning update is requested. Keep the handset unlocked, connected,
in portrait and available exclusively for the benchmark through cleanup.
The app suppresses idle sleep only during its foreground task. The iOS driver
does not change any display, privacy, authentication or accessibility setting.

The rehearsal uses a pinned iPhone 17 Pro simulator. Provide
`DOMPORT_SIMULATOR` to reuse a dedicated booted instance, or leave it unset
for a disposable simulator. Rehearsal data cannot populate a physical cell.
The simulator and phone paths both use XCUITest with a real touch and
application-scoped screenshots. Run the collection checks with

```sh
node --test tests/bench-startup/ios/index.test.mjs
```

## What the timestamps mean

All times are device uptime in decimal nanoseconds. The app and UI test
runner use the same monotonic clock. A loopback socket authenticates a single
app launch and synchronizes preparation, entry, capture and settlement.
A trial gets a new private profile. For a warm URL the app creates a separate
priming document, disposes it and reuses only its private website data store
or Domport profile directory. The server records both requests and VM activity.
The peer, WebView and Domport use the same safe-area viewport. Only the real
entry call and subsequent work are timed. The runner samples the app from
another process and checks the card's color, both boundaries and adjacent
white pixels. Screenshots are discarded after measurement.

* Each capture records the interval from the beginning of the previous
  mismatch to the end of the first matching exposure, bounded below by the
  entry or actual input event. With no preceding mismatch, the lower bound
  is the entry or input itself. `clock.body` and `clock.response` use the
  conservative upper ends. The pixels cannot identify a unique earlier
  compositor frame. Compare intervals, retaining overlapping results as
  ambiguous. The in-app display observer is separate lifecycle evidence.
* The window records real touch delivery before dispatch. The input clock
  starts at the system touch-up timestamp. Its pre-dispatch arrival is
  retained as `clock.inputDispatch` so delayed delivery stays in the latency.
  The first measured CADisplayLink callback records a simultaneous media
  time, uptime and monotonic bracket. The logical scene, visible response and
  host delivery count are separate observations. Raw CADisplayLink intervals
  and expected periods retain dropped and variable-duration frames.
* The idle and settled records carry TASK_VM_INFO physical footprints and
  their measurement time. Settlement is five seconds after the first body
  exposure. The WebKit process is sandboxed separately. The in-app probe
  cannot enumerate its memory or prove that iOS retired every process from
  an earlier profile. These rows explicitly identify incomplete coverage.
  The physical gate requires an independently authorized collector tied
  to these same process IDs, times and trial identities before comparing
  memory. A completed trial is only one input to the protocol verdict.

## App-scoped Instruments evidence

Set `DOMPORT_IOS_INSTRUMENTS_DIR` to a fresh absolute directory for an
independently authorized physical session. Leave it unset when no scoped
collector is available. The driver never starts recording, selects another
process, changes the device configuration or requests elevated privileges.

When enabled, the app announces the benchmark's PID in
`ios/capture-N.json` at the beginning of cell N. The launcher includes the
temporary test bundle ID, cell number and commit. There is a 30-second
lead-in outside the measured interval for each cell. Target just that PID
with the Activity Monitor and os_signpost instruments. Use a sample period
below 500 ms and ensure the scoped process table includes WebKit service
tasks and their responsible PIDs. Do not collect a system-wide trace.
An Instruments version or entitlement that cannot expose attributed
tasks leaves the memory requirement open.

Place each finished capture in its own decimal cell directory below the
selected root. Use either a single-run `N/capture.trace` with the exact
target PID on both tables or the corresponding Xcode XML exports
`N/sysmon-process.xml` and `N/os-signpost.xml`. Publish the directory
atomically after export. The reader accepts the exact numeric target PID
in the export XPath or on its node. The trace helper checks the table of
contents before issuing either scoped export. After releasing the phone
the runner allows up to three minutes for the last cell to arrive.

The physical trial publishes two public signposts under
`dev.domport.startup` / `Footprint` / `DomportMemory` containing the
commit, trial index, edge, PID and app uptime sample. The importer bounds
both clocks at those markers. It requires a matched application snapshot
after preparation and no more than 500 ms before entry. Settlement uses
the first sample after the second marker, inside the 5.0–5.5 s window
after body exposure and before the scene is released. The application
keeps the view alive during this extra window, outside frame accounting.

Each `ios/instruments-N.json` retains the hashes of both XML tables, the
application signposts and the ordered numeric process snapshots with
their fixed roles, responsible PIDs and death flags. It excludes process
inventories, paths, backtraces and unrelated messages. The primary
`ios/cell-N.json` files retain their exact original bytes. Offline review
checks their hashes against `ios/sources.json`, verifies the separate
sample copies, checks the run, PID and trial clocks and recomputes the
child contributions. Missing service ownership, stale cold WebContent,
late samples and absent inputs cannot qualify a physical comparison.
Run the parser and substitution regressions with

```sh
node --test tests/performance/ios/instruments.test.mjs tests/bench-startup/ios/index.test.mjs
```
