# Registered launch and recovery

A trusted native host constructs a new `Recovery` per account-scoped
`versions::Store` and supplies it as the registration's `StartupGate`.
Process startup replays confirmed decisions. Only explicit app entry calls
`pin(document)`. Retain the returned lease for the whole session.

## Native registration

The registration payload uses strict UTF-8 JSON. Construct it in native
code, pass it to `runtime.registerApp(configJSON: data)` in Swift or `runtime.registerApp(data)` in Kotlin, then call
`view.open("catalog")`. Never expose the payload to page or React Native
JavaScript, package files, command manifests, console output or build logs.

| Field | Native value |
|---|---|
| `format` | Integer 1 |
| `app`, `channel`, `account` | Registered identifiers, such as catalog, stable and test-profile |
| `origin`, `mount` | Canonical HTTPS origin and approved absolute mount, such as https://catalog.test and /app/ |
| `engine`, `abi` | Host compatibility, such as 0.1.0 and 1 |
| `target`, `registrations` | Actual linked target ios or android and its native capability registrations, empty for the catalog example |
| `signingKey`, `approvalKey` | Lowercase hex of the 32-byte release and independent rollback public keys. Approval may be null. |
| `localKey` | Lowercase hex of 32 random bytes from private native key storage, kept across upgrades and scoped to the account |
| `bundle`, `bundledPath` | Pinned lowercase SHA-256 and absolute bundled DPK1 path, or both null |
| `quota` | Positive byte limit for installed content |
| `directory` | Absolute private non-backed-up account directory passed to Store.open. Its updates subdirectory holds expendable partial files. |
| `endpoint` | Canonical HTTPS deployment origin without a path, or null for offline-only registrations |
| `loopbackCa` | Null in production. Isolated test builds may specify a temporary PEM root solely for literal loopback. |

Each process supplies only real, fresh native presentation evidence for the
active surface, generation, mount revision and lease. A nonempty splash,
an acknowledgment, or a JS callback cannot establish presentation. Send
`Initialized` separately after the document initialization checks succeed.
The gate promotes a candidate only after both signals. A normal exit or
background transition retires the diagnostic ticket without quarantine.
`Failed` is reserved for a confirmed startup failure. Do not send it for
a transient update error, revoked background budget, or a navigation away.

At the first registered entry, initialization waits for the document load
and the successful evaluation of parser-owned blocking and deferred scripts
from the signed package, including inline scripts and module top-level await.
Optional async scripts and external resources do not attest startup. Pending
evaluation or a transient transfer error cannot promote a candidate. A
deterministic startup exception retires that document, quarantines only the
matching staged digest and tries one installed stable, previous or bundled
version. A failed fallback stops there. A newer explicit request takes priority.

A native diagnostic observer receives a single-use attempt ticket before
candidate evaluation. Keep it private. A trusted process supervisor may
report the same ticket on the next launch only with independent evidence
of a crash during that exact attempt. A leftover ticket, timeout, or absent
completion is insufficient. The authenticated journal persists a confirmed
failure first. If recovery itself is interrupted, the next operation retries
quarantine under the catalog lock. A newer candidate or already-promoted
stable release cannot be demoted by that retry.

## React Native host

Wrap the existing native `DomportServices` with `RegisteredApps`. Supply
the permitted app ID and channel and a native configuration closure. The
wrapper registers once for each attached SDK surface. A React prop with
`kind: "app"`, `appId: "catalog"` and `channel: "stable"` opens it.
An explicit reload starts another document on the same surface. The
registration, account and keys remain private to the native code.

The optional `observer` closure runs synchronously on the document thread.
Connect it to private crash diagnostics. A `confirmedCrash` closure can
return the ticket matched to a confirmed process crash for the same account
before the first entry. Supply each report once. The wrapper queues native
registration, crash confirmation and open in that order. The owning scene
or activity tracks background transitions and disposal retires live markers.
The native `readLaunchLog` callback supplies redacted launch history and the
current bundled, stable and staged versions.

Run `node tests/ota/activation/run.mjs --stage integration --platform ios --sha "$(git rev-parse HEAD)" --out /absolute/new-directory`
from a clean checkout. Use `--platform android` with a dedicated emulator
for the Android lane. Each lane executes the recovery and command tests,
interrupts real mobile processes and runs a registered React Native app.
The trace checks one process, two document entries and the exact ordering
of crash marker retirement, native frames and the version transition.

## Native command controller

The development host may bind a private Unix socket in an owner-only 0700
directory. Set the socket mode to 0600, accept one newline-terminated JSON
request of up to 4096 bytes per connection and pass it to the registered
`recovery::control::Controller::dispatch` on the document owner thread.
Return its JSON bytes, or an empty object on denial, and close the connection.
Select the account and registration before accepting commands. Scoped
controller state owns the updater, the current operation and bounded launch
history. No signing keys, local keys, diagnostic tickets, scripting callbacks
or arbitrary file paths cross this channel.

Set `DOMPORT_RECOVERY_SOCKET` in the trusted local CLI environment.
The manifest contains only these four fields.

```json
{"format":1,"app":"catalog","channel":"stable","account":"test-profile"}
```

`domport ota status --manifest request.json` inspects current state and
launch events. `domport ota activate --manifest request.json` requests
native acquisition for the next explicit entry. Poll status to observe
completion. The active document stays pinned and the normal startup proof
is still required at the next entry.
