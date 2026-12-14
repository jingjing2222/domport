# Physical startup trial

`plan.json` is an object with protocol 1, sha, platform, stage, physical, warmups, samples and trials.
Run the trials exactly in order. One trial identifies a single host. A cell consists of all
three hosts in rotating order for the warmups, followed by all three for the measured
rounds. A cell has a single scenario, network, cache treatment and requested refresh
rate. A rehearsal uses a shorter plan and cannot count toward the physical results.

Each trial has these fields.

| Key | Values |
| --- | --- |
| index | Unique integer starting at 0 |
| cell | Integer starting at 0 |
| round | Integer starting at 0 in each cell, including warmups |
| warmup | Boolean |
| host | native, webview or domport |
| scenario | One of the seven startup entries in the frozen matrix |
| network | update-delayed-5000ms, update-unreachable or loopback |
| hz | 60 or 120 |
| cache | cold-reset or warm-primed |
| version | 1 for bundled, 2 for stable, recovery and first acquisition, 3 for new candidate and both URL loads |

Use a fresh private root for each trial. Retain no web data, views or processes across
cold entries. Prime a warm URL with the identical payload on the same profile and dispose
the priming view before timing. Start timing after setup at the host entry call. Include
all work to create the SDK, register and enter, create the native view, or create and
load the WebView. Collect baseline memory before this call. Use stable display refresh
through the run. Never change device-wide settings. Keep failed and unmatched runs.

Run the native peer, system WebView and Domport on the same safe-area viewport.
The screen is white. Its only control is a solid blue #0066ff block, height 48,
width 260 minus 20 times the version, at the top left. A tap changes the color to
#ffaa00 and reduces width by 50 while keeping the left edge fixed. The web payloads
have no dependencies on API data. They read the initial and mutated widths in JS.
The bad candidate in recovery fails inside an inline entry script before presentation.
In first acquisition the WebView loads the equivalent remote page. For URL loads
append no extra query parameters. For other web baselines use the local HTML file.
Only Domport uses the registered signed bundle or private store.
Use an actual OS input path. Establish display from the first compositor frame
containing the matching visible card and validate colors at both sides of its edge.
Do not use the splash, a layout callback, JS execution, an accessibility notification,
or the mount acknowledgment as proof of display. Record the acquisition method.

## Native helper

Build this test's Rust archive with features `startup-probe,remote-test-ca`.
Call `int32_t dp_bench(const char *request, char *dest, size_t capacity)` off the
critical path, using UTF-8 JSON with a trailing NUL and a 256 KiB output buffer.
A nonzero status is a setup failure. Calls are serialized within the test process.

| Operation | Additional request fields | Reply |
| --- | --- | --- |
| init | assets, an absolute path to a private copy of this directory | origin, ca (PEM) |
| prepare | index, directory (a new empty private trial directory) | registration (object or null), url, ca, html (absolute path), version |
| trace | index | requests and store observations for that exact trial |

Use the returned registration with `registerApp` and open its app, catalog.
Use configureRemote with the trial directory and CA before Domport URL loads.
Never write the registration object, signing material or local key to a log.
For an update-unreachable trial the endpoint is disabled. A delayed trial has a
real local listener with a 5 second delay. Any unexpected request is preserved.

## Output

Write complete rows in plan order. Retain the whole trial object as `trial`.
Use decimal strings for nanoseconds from one monotonic device clock, bytes as
integers, geometric values in CSS px, and scale in pixels per CSS px. Missing
measurements must be null with an explanation in `unavailable`. Never use zero as
a placeholder. Failure rows retain trial, sha, status FAIL and a reason.
The app produces one JSON array per cell. Call `await onBatch(rows)` in the Node driver
as each one arrives. Android also calls `onRow` after appending each raw trial.
Only batches matching the plan and delivered rows count as complete. A device
interruption cannot mask a failed trial in a previous cell or in a pending
Android batch. Partial captures are diagnostic only.

Android rows also include `tap`. A successful row requires `requested: true`,
an integer `ackIndex` equal to the trial index, `down: 1`, `up: 1` and
`cancel: 0`. The host sends the acknowledgement only after the command
returns successfully. The app records it on the same serial worker that
submits the row. Acknowledgement alone cannot establish input delivery.
The activity counts its own touch events from the request until the trial
ends. A count of 2 means two or more. The record excludes coordinates,
device identifiers and event contents. Failure rows keep the counts and
use null for a missing acknowledgement. An interrupted connection may
prevent the app from submitting a row. No second tap is allowed.

From the time it requests input, the activity requires exactly one contact
on its own window. DOWN, any MOVE events and UP must carry the same pointer
and down time. Event times must be nondecreasing. A cancellation, additional
contact or out-of-order event fails the trial. Contact identity is transient.
The existing display and response observations are still required.

The separate `android-tap-commands.jsonl` journal stores the SHA, trial index
and ordered host timestamps in nanoseconds. `input` precedes the system command,
`returned` follows a normal return, and `reply-queued` means the socket write
returned. The app must still confirm the acknowledgement and observe input.
`row-pass-claim` records a claim before validation. A missing journal entry
cannot establish whether a command reached the device. Compare times only
within the same clock. No host timestamp contributes to app latency.

| Key | Required value |
| --- | --- |
| sha, trial, status | Build SHA, exact plan row, PASS or FAIL |
| environment | Object with viewport [width,height], scale, textScale, fonts (array of font SHA-256 digests, empty for this text-free scene), thermal, power, webview (system version string) |
| clock | Object with entry, body, input, response, settled, apiWait and periods (array of at least 5 measured frame intervals) |
| display | Object with method (nonempty string), before and after. Each has width, height and color (lowercase #rrggbb), derived from visible pixels |
| memory | Object with metric (phys_footprint or pss), idle and settled. Each has self (bytes), children (array of child footprints), complete (true only if all relevant processes are included) |
| lifecycle | For Domport, an array of objects with kind (start, commit, complete, downloading, ...), generation, request, and time. For other hosts use an empty array |
| widths | For Domport, the ordered offsetWidth observations from the page, as numbers. For other hosts use an empty array |
| server | Native helper trace response |
| jank, lostInput | Counts from actual frame intervals and input tracking |
| unavailable | Array of explanations, empty when complete |

On Android record `clock.firstFrameNs`, `clock.firstCallbackNs`, and
`clock.lastFrameNs` as decimal nanosecond strings. Keep `clock.callbackCount`
as an independent integer. Both the period and target arrays have one fewer
entry than that count. Retain zero intervals and their corresponding targets.
The integer sum of the periods must equal the difference between the last
and first frame timestamps. Stop collecting before measuring settled memory.

The first scheduled frame can predate host entry. Its callback is observed
after entry, on the same monotonic clock. These endpoints locate callback
intervals relative to input. Only the independent sampled pixels bound body
and response presentation.

Take the settled memory snapshot five seconds after first body presentation.
Input and response may occur within that interval. A native and WebView baseline
must use the same observation and input mechanisms as Domport. The host's own
memory alone cannot certify a multi-process WebView. An authorized OS collector
may augment memory if it identifies the same run, PID set and observation times.
Record separate evidence when memory or presentation cannot be measured.
