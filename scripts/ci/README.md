# Domport checks

Run commands from the checkout under test. Keep output in new absolute directories outside it. The [application matrix](../../contracts/matrix/applications.json), [standards](../../contracts/matrix/standards.json), [benchmarks](../../contracts/matrix/performance.json), [sites](../../contracts/matrix/sites.json) and [runners](../../contracts/matrix/runners.json) define the frozen criteria. An implementation check, contract replay and native acceptance answer different questions.

## Status names and triggers

| Required status | Trigger | What it verifies |
|---|---|---|
| `domport / fast` | Pull requests to `integration/domport` or `main`, using the exact PR head | Locked dependency restore, Rust format and lint, contracts, C ABI, targeted core and VM tests, generation, harness and implemented shared checks |
| `domport / integration / ios` | Every integration push and same-repository changes to the hosted runner, using the exact tested SHA | ARM64 iOS and simulator linkage, Swift generation, iOS SDK build, eligible device checks and pinned browser references |
| `domport / integration / android` | Every integration push and same-repository changes to the hosted runner, using the exact tested SHA | ARM64 Android linkage, Kotlin and JNI, Gradle SDK build and unit tests, eligible device checks and HTTPS WordPress setup |
| `domport / acceptance` | Ready W13 PR, ready integration PR, default-branch merge group and actual main push | Both physical runs and the entire matrix at one stage and exact commit. A draft or skipped job never supplies acceptance. |

The hosted jobs run with read-only repository access. They never run PR code on a personal runner. Fast and integration jobs upload per-attempt logs on failure too. Each collected result has its own host label. A missing future entry is `NOT RUN` in discovery. An unavailable simulator or emulator is `BLOCKED` for that step. The integration build can still pass the available build and test checks. Inspect the unexecuted list in `run.json`. Requested individual tasks and full gates fail closed. Exit codes are 0 for a completed scope, 1 for failure and 2 for unavailable required execution. The paired gate exits nonzero on any missing or invalid record.

### Hosted development checks

The P06 integration dispatcher runs the development entries for W06, S06, S07, S08 and O06 only on GitHub-hosted disposable runners during the integration stage. Each implemented suite must provide its entry and an evidence file. Its result must identify the same commit, platform and stage and declare `smoke: true` and `acceptance: false`. These checks cover the dependencies and execution available to that host. They cannot supply a matrix cell. The fast lane, direct task runs, local integration, W13, candidate and main keep their normal entries.

The hosted bootstrap installs pinned browser binaries after the frozen restore. When the RN sample is present it also prepares NDK 29 on Linux or the pinned xcodeproj gem in a temporary gem directory on macOS. The ordering and remote checks share a disposable iOS simulator which the job removes on exit. Per-run output stays under the runner's temporary directory.

## Local checks

Use Node 24.18.0, pnpm 11.17.0, Rust 1.96.1 with clippy and rustfmt, and libclang. The CLI installs the frozen pnpm lock and uses locked Cargo commands. The [hosted setup](hosted.sh) shows the per-target SDK and bindgen flags. For local development set the corresponding variables in the caller's environment. Do not run the hosted bootstrap on a personal machine.

```sh
sha=$(git rev-parse HEAD)
runs=$(mktemp -d)
node scripts/ci/run.mjs list
node scripts/ci/run.mjs doctor --sha "$sha" --out "$runs/doctor"
node scripts/ci/run.mjs fast --sha "$sha" --out "$runs/fast"
node scripts/ci/run.mjs task --id P06 --sha "$sha" --out "$runs/harness"
node scripts/ci/run.mjs task --id P14 --platform ios --sha "$sha" --out "$runs/render-ios"
```

For iOS, select Xcode in `DEVELOPER_DIR` and its toolchain library directory in `LIBCLANG_PATH`. Install the `aarch64-apple-ios` and `aarch64-apple-ios-sim` targets. The replay creates and retires a separate iPhone 17 Pro simulator on iOS 26.5.

```sh
node scripts/ci/run.mjs integration --platform ios --sha "$sha" --out "$runs/ios"
```

For Android, set `JAVA_HOME` to JDK 17 and `ANDROID_HOME` to the SDK with API 36, Build Tools 36.0.0 and NDK 27.1.12297006. Install the `aarch64-linux-android` Rust target and add `x86_64-linux-android` for x86 emulators. Set `ANDROID_SERIAL` to a dedicated emulator. The replay installs and removes its sample app. The hosted x86_64 emulator uses KVM if available. On a disposable GitHub-hosted Linux VM where the runner lacks the device group, the system setpriv tool starts just the emulator as the same unprivileged user with the existing KVM group. The job never changes device permissions or account membership. Software emulation has a separate boot deadline. A boot failure records the emulator log and fails the job. It supplies only a development check.

```sh
node scripts/ci/run.mjs integration --platform android --sha "$sha" --out "$runs/android"
```

The paired command requires both dedicated ARM64 devices with `DOMPORT_SIMULATOR` set to a booted simulator UDID and `ANDROID_SERIAL` set to a booted emulator. Specify `--id P07`, `--id P08` or `--id P13` to run one probe.

```sh
node scripts/ci/run.mjs mobile --sha "$sha" --out "$runs/paired"
```

On Apple silicon, install the pinned Playwright browser builds. WordPress requires Docker Compose and OpenSSL. Run one service with `--service references` or `--service wordpress`, or both together.

```sh
pnpm install --frozen-lockfile
pnpm exec playwright install --only-shell chromium webkit
node scripts/ci/run.mjs services --sha "$sha" --out "$runs/services"
```

[Service hooks](../../tests/harness/services.mjs) expose `withHttpServer(handler, useURL)`, `withReferenceBrowsers(useBrowserAndName)` and `withWordPress(useSite)`. The HTTP smoke case holds the tail until an inline script sends an acknowledgement. Verify pinned executable hashes and versions before comparing browser traces. The WordPress hook creates a fresh digest-pinned database and installation behind a loopback TLS proxy. Its callback receives `url`, `ca`, a scoped `fetch(path)`, `wp(...args)`, `version`, `php`, `database` and `project`. The CA applies to this isolated fixture. Browser processes, connections, Compose volumes and temporary secrets are cleaned up in finally blocks. S06 and S07 own deployment and differential cases.

## Registering a task

[The registry](tasks.json) fixes every work order's direct prerequisites, branch, host scope and entry. Built-ins in [lanes.mjs](lanes.mjs) invoke the project's actual test commands. The two initial OS replays are always labelled `contract`. New task runners follow this interface, for example S06 and S07.

```sh
node tests/sites/wordpress/run.mjs --stage integration --platform ios --sha "$sha" --out "$runs/S06"
node tests/ordering/run.mjs --stage integration --platform android --sha "$sha" --out "$runs/S07"
```

A runner creates its output directory and writes `result.json` containing `sha`, `status` and a relative `evidence` path. The file must exist and contain data. Only a successful child process and a matching `PASS` record complete the step. P14 and P15 supply the corresponding raw render or extension proof described below. The shared platform name is `shared`. Preserve S06, S07, OTA and startup results separately even when the same harness drives the device.

## W13 and P16

Run once per platform from clean checkouts of the exact target. `tests/e2e/full/run.mjs` is the W13 product suite. It receives the same stage, platform, SHA, output and optional parent flags. A missing suite, unavailable pinned hardware, unvalidated log or omitted check prevents success.

```sh
# W13 uses the integrated acceptance head.
node scripts/ci/run.mjs task --id W13 --platform ios --sha "$sha" --out "$runs/w13-ios"
node scripts/ci/run.mjs task --id W13 --platform android --sha "$sha" --out "$runs/w13-android"
node scripts/ci/gate.mjs --stage w13 --sha "$sha" --ios "$runs/w13-ios" --android "$runs/w13-android"

# On the tested merge candidate, use its real target branch and PR head SHAs.
for os in ios android; do
  node scripts/ci/run.mjs full --stage candidate --platform "$os" --sha "$sha" \
    --base "$base" --head "$head" --out "$runs/candidate-$os"
done
node scripts/ci/gate.mjs --stage candidate --sha "$sha" --base "$base" --head "$head" \
  --ios "$runs/candidate-ios" --android "$runs/candidate-android"

# Repeat from a new checkout of the actual main merge. Always start a new archive.
sha=$(git rev-parse HEAD)
for os in ios android; do
  node scripts/ci/run.mjs task --id P16 --stage main --platform "$os" --sha "$sha" \
    --out "$runs/main-$os"
done
node scripts/ci/gate.mjs --stage main --sha "$sha" --ios "$runs/main-ios" --android "$runs/main-android"
```

The offline gate reads a paired archive without publishing anything. For CI, review a sanitized copy in a separate directory containing `ios/` and `android/`. Omit personal data, credentials and keys at capture time. Use the same gate flags with `--index DIRECTORY` in place of `--ios` and `--android` to validate the pair and create an exclusive `manifest.json`. Verify the copy again using `--capture DIRECTORY`. The index covers paths and SHA-256 of every file. A trusted maintainer can supply that directory as the root of a same-repository evidence branch `domport-evidence/STAGE/SHA` when sharing is authorized. The acceptance job resolves it to a specific commit, records the commit and reads captures as data. Missing records block the job. A rerun of that same build can use newly supplied evidence. A changed candidate requires new runs. The lead must verify the provenance, 43 merges and actual approvals independently. These commands never push branches, change repository protections or publish releases.

## Full runner records

Use [the host contract](../../contracts/host.ts). Every stage writes a new `execution/result.json` with `stage`, `platform`, `sha`, candidate `base` and `head` where applicable, and `checks` keyed by all 13 matrix names. Each result has `status`, `sha` and `evidence`. The WordPress primary cell adds `cases` with six named cases. Each case adds `modes.live` and `modes.replay`. Primary and case indexes need evidence too. The harness preserves `matrix.json` plus distinct `wordpress.json`, `loadingOrder.json`, `ota.json` and `startup.json`, even when execution is unavailable.

Each of the 12 ordinary checks and 12 WordPress leaves has a unique JSON proof. Use paths relative to the execution directory. Every artifact reference inside a proof is an object with `path` and `sha256`. An execution provides the following fields.

- Include `stage`, `sha`, `platform`, `check`, optional `case` and `mode`, `command`, `runner`, `device`, `osBuild`, `physical`, `engine` set to `domport`, `host` set to `runtime` and the actual native `adapter`. Interaction, performance and startup require the pinned physical device.
- Require `executed` true, `fallback` false, and zero `exit`, `failed`, `skipped`, `flaky` and `timedOut`. Reference the actual `log`, `input` bytes and `trace`. Record ordered Observation objects in a JSON array bounded by `execution-start` and `execution-complete` with `data.exit` zero. The bundle digest must match the input bytes on every event.
- The `criteria` map covers the check's exact IDs from the application matrix. Each entry references a JSON result with `id`, `sha`, `status`, a positive `assertions` count and `observations` containing actual event sequence numbers. Pinned standards attach `commit`, `inventoryPaths`, `inventorySHA256`, `files` mapping every selected source to variants with `id`, `status` and `assertions`, plus `unsupported` and `exclusions` arrays.
- Render records `render-read` with synchronous width 300, `render-first` with one creation and one batch at 300, `render-tap` with one native delivery, `render-update` with the same element and native object at 200 and zero creations, and `render-idle` with zero batches. Render and WordPress include PNG `screenshot` and native `hierarchy` references. WordPress includes its actual HTTPS `url` plus `versions` and `responses`.
- Performance attaches `samples`, `webview`, `native` and `counters`. Startup attaches `samples`, `webview` and `presentation`. Loading order attaches `http` and `reference`. OTA attaches `installation` and `recovery`. W13 owns the measured comparisons against the frozen protocol.

The [evidence verifier](../../tests/harness/evidence.mjs) and [contract tests](../../tests/contracts/qa.test.mjs) define the precise field checks. Shape tests run only in temporary directories. They supply no product result.

For a merge queue into main, queue the single integration PR with the merge
commit strategy. The first parent must match the event base and the second
parent identifies the integration commit used to produce the capture.
The check rejects ambiguous history and never follows a moving branch tip.
