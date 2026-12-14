# Remote document acceptance

The URL suite runs in disposable builds. The source checkout and the server's HTML, scripts and styles stay unchanged. The build helper copies the exact tracked sources and adds the Rust feature `remote-observation` to the copied manifests only. It compiles a native observer on the document owner thread. The observer does not execute document script or consume the page's trace queues. It records the real acknowledged revision, native node IDs and selected text, lifecycle, script and resource activity, policy grants and deliveries to native extensions. Input values, header and cookie values, inline script bodies, exception text and URL query values stay out of its reports.

The WordPress gateway can enable equality labels for login cookies and dynamically issued nonces. The labels start over for each live and replay run. The tapes and identity maps live in memory only. The session observer is disabled for the ordinary reference run.

## Integration record

- The W12 merge kept the W10 document policy and journal accounting, W04 image invalidation, text and image backends, framework fixtures and the existing OTA dependency declarations. The framework fixture creates its local policy and accounts for response bytes.
- The W09 merge kept both native input and accessibility hooks, explicit form and radio ownership, all host probes and JNI sources, pending mount state and the native scroll and framework settings.
- The S05 merge kept the W06 fixture resolver alongside the S04 import map, resource events and script handling. The generated binding installation includes pointer, editing, accessibility, worker and child window hooks. The root lockfile includes the networking dependencies and the platform support libraries.
- Real PHP pages exposed missing support for separate HTML documents, hyperlink reflection, filtered tree traversal and live attribute maps. The general DOM changes have independent browser and QuickJS coverage in `tests/webidl/control-cases.js`. The development run without mobile backends was useful for diagnosis. Mobile acceptance requires evidence from each native application.
- The S01 merge retains both cached view identifiers in Android navigation records. In-document fragments leave the active transport in place. Both native host builds stream and hash the linked runtime and require the observation JNI symbol.
- The Android Fabric host checks a pending document layout before drawing. A separate overflowing page exercises scrolling down and back up on both Android hosts, with stable node identity and no layout or mount work during eight forced repaints. The original two-mount RN test remains independent.
- The loading-order run uses the S07 server and its original gates, event validator, negative controls and screenshots. The SDK loads the supplied URL directly. The untrusted TLS endpoint is deliberately absent from the profile. Native observations accompany each server trace. Resource Timing reports zero network bytes on a local hit and retains its decoded size, subject to origin policy.

- A late script regression compares its own execution timestamp to the recorded end of its resource. Both now use the same document clock, including inside a long host turn. Timers remain controlled by the scheduler.
- Broken checksum and truncated-image controls use real HTTP responses. They check each native image failure, the completed zero-sized state of the broken resources, one good image and an adjacent clickable button. The checksum case retains the damaged bytes originally used by the ordering probe.

On a failure, the observer reports a closed category such as network timeout,
denied, decode or script exception alongside the numeric ticket and HTTP status
when one was observed. It never forwards browser exception text to a log.

## Running the suite

Use a clean checkout with the pinned toolchains, Metro dependencies, Docker services and the matrix runner. Reserve the simulator or emulator for the entirety of each command. The RN and SDK applications are disposable and share the same server URL on each target.

```sh
OUT=$(mktemp -d)
node packages/cli/bin.mjs sites --stage integration --paired --target ios --sha "$(git rev-parse HEAD)" --output "$OUT/ios-result"
node packages/cli/bin.mjs sites --stage integration --paired --target android --sha "$(git rev-parse HEAD)" --output "$OUT/android-result"
node tests/e2e/remote/pair.mjs --stage integration --sha "$(git rev-parse HEAD)" --ios "$OUT/ios-result" --android "$OUT/android-result" --out "$OUT/paired-result"
```

The sites command runs the full S08 driver and writes a private receipt that links the CLI and driver sources to the result and observations by SHA-256.

Run the two platforms in sequence when using the same machine. Acceptance stages and paired integration runs bind eight distinct loopback ports derived from the stage and commit. A collision fails before navigation. Neither host can fall back to a different URL. The pairing check reopens the effective addresses and proof artifacts, checks both installation and public paths, and compares all twelve starting URLs across the four actual hosts. Ordinary unpaired development runs keep ephemeral ports.

Use a new absolute output directory for each command. The index links the 24 URL proofs for that platform. Each combination of theme and installation layout runs live and again from the frozen responses, through the SDK and React Native hosts. The Android hosted integration image is marked as a smoke result and cannot substitute for the pinned acceptance runner.

## Development without the dedicated reference stack

Use `node tests/e2e/remote/hosted.mjs --stage integration --platform "$platform" --sha "$(git rev-parse HEAD)" --out "$fresh"` with a fresh absolute output path. This job installs both disposable native and React Native applications. It drives real URLs through navigation, forms, incremental streaming and four framework cases on each host, checks malformed images and verifies Android scroll and redraw behavior. Results explicitly carry `smoke: true, acceptance: false`. Candidate verification requires the full paired commands above, including the live and replayed WordPress sites, browser references and loading-order evidence.

The Android controller waits for the system keyboard to be hidden and for three stable frame callbacks after a native edit. It converts the visible part of the next control into screen coordinates before a single physical tap. A missing activation fails that operation without retrying it.

## Reading a WordPress recording

Each SDK and React Native walk writes a private JSON Lines journal under
`diagnostics/<site>/<platform>-<host>/`. The journal retains native geometry
while the first page settles and records every accepted frame before the
next action starts. A completed DOM can precede a visible native child.
The initial check waits for the Ridge link to have a positive size and to
be visible without scrolling, within the original launch deadline. Only
the normal proof files count toward acceptance. A journal with a failed
or interrupted visit is useful for diagnosis.

During login, logout and reload the observer records the host and document
generation and revision separately. A snapshot that loses a race with a
new mount supplies only its version numbers. It cannot supply a frame.
Each sample includes elapsed and round-trip times on the controller clock
and identifies mount and presentation events for the current generation.
The journal omits field values, paths, request bodies and response text.

For every REST or AJAX activation, the staged client exposes its latest
fetch or XMLHttpRequest through the test observer. It records a per-realm
sequence, request ID, method category, delivery stage, status, byte count
and local-response flag. Each pair begins in a fresh document. The action
must span exactly one new request, with an uncompressed body matching the
gateway's status and byte count. Only a completed VM turn delivering the
end of that request qualifies. The separate native action, visible output,
cookie, nonce and route checks still apply. These observations show what
occurred in the interval. They do not identify arbitrary JS callbacks.

Before the next action on a new document, the journal records load
failures and fixed summaries for the page stylesheet, jQuery and the
permission handlers. The scripted walk checks each required plugin and
jQuery script against the resource ticket and the document's execution
trace. A missing dependency cannot become a later gesture timeout.

Before checking each pair, the harness writes a private traffic summary
alongside the journal. Numeric labels connect gateway requests to resource
events and local cache hits, including the logout and post-expiry pages.
An asset number groups paths without a query for diagnosis. The route and
session checks still require the full original request. The summary omits
paths, credentials, response bodies and headers.

Each recorded response has a tape-local source number and separate integer
labels for its exact route, requesting session and validator variant. Labels
exist only inside one live/replay pair. The raw URL, payload, login cookies,
validator values and nonces remain private. A mutable request must match
its recorded response and session exactly once. Navigations, submissions,
redirects and API actions must retain their original order.

For public assets a preload racing with an import can change which request
already has a cached body. Replay still requires the exact validator
variant, captured status, headers, chunks, body and origin. Compare the
ordered requesting sessions separately for each resource. Reuse is limited
to an exhausted immutable variant in the exact same request context. This
includes cookie order, authorization, and the REST nonce even when two
public responses have identical bytes. The verifier rejects unmarked
duplication, missing sessions, changed validator combinations, and altered
responses.

Each proof links a pair of recording audits, first with scripts disabled
and then with scripts enabled. The audits count completed W11 local cache
hits and HTTP 304 validations separately for live and replay. An omission is
a live immutable response the replay did not use. A repeat is another read
of a recorded immutable variant. Neither is counted as a local cache hit.
The request counts describe extra or absent requests within the verified
sequence of sessions. All underlying response and presentation records
remain available for independent checks.

Android commands bind each response to the launch session, controller instance,
sequence and operation. The controller records its last stage separately from
the response. Timeout diagnostics include the operation, stage, sequence and
poll count. They omit the request, page, credentials and raw device errors.
Only absence of a response file permits another read. An activation is sent
once. Run `node --test tests/e2e/remote/android/mailbox.test.mjs` for the
stale-controller, deadline, transport and redaction checks.
