# Execution boundaries

The native embedder and the application registry are trusted. Input controlled by a
site, application code, frames, service responses and package metadata can all be
malicious. A filename, an origin string supplied by script, a manifest or the presence
of a client library cannot establish native authority.

## Admissions and denials

* Each top-level load uses a fresh QuickJS runtime and Rust document. Standalone
  source has an opaque principal and no persistent web storage. An ordinary network
  load uses its final HTTP(S) origin and the active account. Credentials in a URL
  are rejected. A child gets its own unprivileged principal even when the origin
  coincides with a registered app. Workers get a separate runtime and copied data.
* The native package source must verify the release, hold its lease, and supply an
  admitted application policy before the first script runs. App, channel, canonical
  HTTPS origin, account and a live lease must agree. A lease value is a reference
  for the trusted store to validate. Comparing its fields does not verify a signature.
  Ordinary web pages have no API for constructing or injecting one.
* Native registrations provide the maximum set of generated operations. An installed
  app may receive only explicitly permitted methods. Probe methods are excluded.
  The trusted extension fixture entry has a separate registry and accepts probes
  only through the host's explicit test switch. The standard HTML, script and URL
  entry points never call that entry. The execution policy checks the document,
  principal, method identity, version and scope. The extension queue separately
  checks handles, negotiation, pending calls and current access, including at
  completion. The OS provider checks authorization again at dispatch.
* A script sharing the app realm can call anything the app can call. For downloaded
  code in this realm the native loader must check the exact final HTTPS URL and
  SHA-256 of the decoded bytes against host pins before evaluation. Query strings
  are significant. Fragments are excluded. Per-response checks for mixed content,
  CSP, integrity, MIME type, CORS and redirects also belong in the resource loader.
  A document subject to a less trusted policy needs its own realm.
* The data partition includes origin, account and any app and channel. Installed
  release resources have a further release boundary. Switching releases preserves
  the application's data identity. Updating the web origin or account changes it.

## Lifetime and limits

A failed staged load retires the candidate. The preceding document and its pending
mount acknowledgment remain valid. Successful replacement closes the old policy,
revokes the VM and its descendants, interrupts workers, and rejects stale callbacks.
Callbacks also carry a weak reference to the actual admission so numeric ID reuse
cannot restore a retired capability. Revocation can narrow authority during a
session. Widening it requires a new admission.

The QuickJS runtime enforces heap, stack and turn budgets. The Rust document limits
resident node and attribute counts, text and attribute bytes, and undelivered
mutation records and payloads. Detached nodes still count. A move checks both sides
before modifying the tree. At observation checkpoints large native journals retire
only after the changes have been copied into JS records. Missing style history
triggers recomputation. The native budget is shared by the entire frame tree and
caps resource reservations at 64 MiB of response data, 128 pending requests,
32 million decoded pixels and eight workers. The tree has at most 128 descendants
and a maximum depth of 32. Child closure releases a frame slot. A worker thread
holds its slot through actual exit. Resource consumers must hold a reservation for
as long as they retain a buffer, including after cancellation.

These limits concern the specified payloads. They do not measure total RSS,
allocator overhead or OS caches. The VMs are thread-confined and share the host
process. They do not protect against a compromised native provider or memory
corruption in native code.

## Verification

Run the shared task from a clean checkout with an unused absolute output directory.

```sh
node scripts/ci/run.mjs task --id W10 --platform shared --sha "$(git rev-parse HEAD)" --out "$OUT"
```

Run `tests/isolation/mobile.sh` with a booted ARM64 iOS simulator and Android
emulator selected by `DOMPORT_SIMULATOR` and `ANDROID_SERIAL`. Both executables
exercise the same eight cases, actual workers, engine limits, the shared client
bundle and the runtime's extension dispatch queue. This test does not evaluate
device vibration, transport certificates or package signatures.
