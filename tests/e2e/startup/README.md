# Startup capture and verification

Run from a clean checkout. Select the pinned disposable hardware using the [device session](../full/devices/README.md) and provide a new, absolute output directory outside the checkout. Device work is opt-in for the exact commit. The setup creates a temporary test ID and uses isolated accounts, release keys, profiles and a loopback TLS peer.

```sh
sha=$(git rev-parse HEAD)
out=$(mktemp -d)
node tests/e2e/startup/run.mjs --platform ios --stage integration --sha "$sha" --out "$out/ios"
node tests/e2e/startup/run.mjs --platform android --stage integration --sha "$sha" --out "$out/android"
```

The integration defaults run 33 development trials on an ARM64 emulator or the pinned simulator. These records expose functional failures, timing intervals and incomplete measurements. A passing rehearsal always carries `smoke: true`, `acceptance: false` and `performance: BLOCKED`. The hosted entry builds a release application and runs the real signed host loader with injected gate signals. It reports no device observations.

Use `--physical` for a dedicated device in development. W13, candidate and main automatically require matching physical hardware. Set up app-scoped Instruments capture before the iOS run as described in the [iOS acquisition notes](../../bench-startup/ios/README.md). An unavailable or incomplete WebKit process sample prevents certification. On Android, PSS collection verifies the live application PID and each renderer binding. Input is limited to the exact foreground activity on the default display. Only the owned test installation is reset or uninstalled. Never use a personal application profile as the test host.

## Measurements and review

Read the [protocol](../../bench-startup/PROTOCOL.md) and [frozen matrix](../../../contracts/matrix/performance.json). Each platform has 22 physical cells. Each cell includes the five warmup rounds and 100 measured rounds for all three hosts. At 6,930 trials the five-second memory wait alone takes at least nine hours and 37 minutes per platform. A warm URL uses one prime and the same private profile. Signed releases and URL scenarios are reported separately.

The server records connections and every request, payload digest, delay target, completion time and trace cutoff. A conditional reply requires a previously flushed representation. Late background replies cannot migrate to another trial. The ready-local gate uses the actual presented generation, with no OTA work in its critical path. No fixture waits for API data. Dispatch, presented-marker and settlement timestamps use an OS monotonic clock. A positive screenshot bounds the visibility interval. The analysis carries that uncertainty into the nearest-rank comparison. Missing, ambiguous, variable-rate and out-of-window evidence cannot pass.

The archive contains the generated plan, public package and TLS hashes, build identifiers, original native capture, one JSON file per cell, derived analysis and a machine-readable result. Failed runs retain the completed cells, partial native data and failure reason. Never splice a partial cell into another run. Use a fresh output directory for a rerun. `reviewStartup(out,identity)` reopens original device samples and rederives functional and timing reports. `validateStartup(out,identity)` also requires a passing physical comparison and regenerates every trace, presentation and criterion link independently.

```sh
node --test tests/bench-startup/*.test.mjs tests/bench-startup/ios/*.test.mjs tests/performance/ios/instruments.test.mjs
cargo test --locked -p domport-ffi --features startup-probe --lib startup_probe::host::
```
