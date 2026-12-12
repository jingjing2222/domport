# Native background updates

The registered host creates an `Updater` for each app and channel. Supply its
existing `versions::Store`, the canonical HTTPS origin of the deployment
service and an absolute private, non-backed-up cache directory. Every process
using that registration must use the same directory. The web page cannot
select credentials, update origin, release, target capabilities or trust roots.

## Host lifecycle

* On an explicit app entry, pin the first compatible local version in the
  store. Create an inert `updater.entry(generation)` for that surface. Keep the
  original lease for subdocuments and lazy imports. Preparing this guard
  performs no I/O and starts no worker or VM.
* Forward the host's actual presentation callback to
  `entry.presented(generation, meaningful_body)`. Pass false for the splash,
  a blank frame, a submitted mount or an acknowledgment. Retire the guard
  with that surface's document. A stale generation or repeated callback
  returns no job. An eligible presentation starts a check immediately on
  a dedicated native worker.
* Call `updater.prefetch()` explicitly to warm a registered app before entry.
  If there is no compatible installed or bundled release, the first entry
  may wait for this acquisition. On completion pin from the store again.
  Keep ordinary URL loads out of the registered-app update path.
* Hold the returned `Update` and observe `progress()` and `result()` from
  the native event loop. Calls while work is in progress share one job.
  An independent process competing for the same partial receives `Busy`.
  On suspension or budget expiry, `cancel()` applies to the shared job.
  It interrupts a pending response, backoff, download or precommit install.
  A catalog rename that has already committed wins the race. A new explicit
  request can resume after the job finishes.
* Treat `Current` and `NotModified` as no change. `Staged` makes a release
  available to the next explicit entry only. Keep the active document,
  selection, keyboard and input queue intact. Recovery owns successful
  promotion and confirmed failure handling. A network error or cancellation
  leaves those decisions untouched.

## Transfer and trust

The client uses the deployment package's signed DPC1 and DPK1 routes with
certificate verification, fixed paths, no redirects, no proxy inheritance,
no cookie store and identity content coding. The optional test CA applies
only to a literal loopback host. One partial file per registration contains
a digest and an untrusted prefix. Every retry rechecks the signed channel.
A changed digest starts from scratch. An exact 206 and strong If-Range
validator permit appending. A complete 200 restarts the body. The native
store checks the signed index, target registrations, every asset, full
package digest, high-water mark, independent rollback authorization and
schema compatibility before atomically staging the package. Conditional
checks use an in-memory ETag only while the verified release remains the
selected compatible local version.

The default is three attempts with a 90-second deadline per request and
exponential backoff from 400 ms for network faults, 408 and 5xx responses.
Disk capacity must cover the temporary prefix and the store's separate
verified installation. Treat exhausted storage or exhausted retries as a
failed update. Feed progress and outcome to the host without logging bodies
or key material.

## Verification

After `pnpm install --frozen-lockfile`, run the shared task from a clean checkout.

```sh
node tests/ota/update/run.mjs --stage integration --platform shared \
  --sha "$(git rev-parse HEAD)" --out "$(mktemp -d)/update"
```

The test listener signs fresh packages, accepts real HTTPS connections,
gates responses on input and cuts transfers at known byte offsets. The
termination case kills a separate native process, then reopens the same
store and cache. Its active-document assertions use QuickJS and the DOM.
The presentation guard is tested at the host callback boundary.

For an additional native smoke run, set `DOMPORT_SIMULATOR` to a booted
arm64 iOS simulator UUID and `ANDROID_SERIAL` to a dedicated booted arm64
Android emulator. With the Rust targets and Android NDK configured, run
`node tests/ota/update/mobile.mjs`. The two native executables use the same
signed release pair and HTTPS service. The Android port map is temporary
and refuses to replace an existing mapping. The probe checks disconnection,
byte-range recovery, pinned input, next-entry adoption and a conditional
304. Actual body presentation and physical startup timings belong to O05
and O06.
