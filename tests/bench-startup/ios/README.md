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
