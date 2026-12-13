# Script scheduling

The document owner gives `Scripts::new` an admitted VM, shared resource graph and inline policy, then passes that scheduler to `DocumentStream::with_scripts`. Network completions update the graph. Only the document thread advances `Scripts::step`, which delivers script events and enters QuickJS outside graph borrows.

On `Parsed`, publish `interactive` before calling `begin_deferred`. On `DeferredDone`, deliver `DOMContentLoaded`. Check both `delays_load` and the graph's independent load count before publishing `complete` and dispatching load. Continue servicing `pending` after load for module promises and dynamic imports. On replacement, use the stream's new VM and the scheduler's new resource graph. Close the scheduler on retirement.

Run `node scripts/ci/run.mjs task --id S04 --platform shared --sha "$(git rev-parse HEAD)" --out "$(mktemp -d)/order"` in a clean checkout with the pinned browsers installed. The Rust suite drives held and failed responses through the document graph. The differential compares the same HTML and asset bytes in Domport and real HTTP runs of Chromium and WebKit. It checks required edges, duplicate events and observations, allowing the browser to choose legal async ordering. The result includes the fixture hash, request completion order and browser versions. Network policy and native presentation have separate integration checks.

The HTTP integration case uses a separate loopback origin, the W11 client and
real QuickJS evaluations. It observes script-src nonce and strict-dynamic
decisions, a blocked inline and external script, a mismatched SHA-384, a
dynamic module, and an imported child. The server completes B and the graph
before A. The test requires A, its microtask, the graph, B and DOMContentLoaded
in that order.

Use `Resources::for_client` with the document's W11 client. A static import can
consume one matching parser modulepreload when every effective script policy
treats those initiators alike. The actual request keeps its parser flag. A
client change, a different nonce, credentials, integrity or referrer policy,
a cache change or strict-dynamic blocks this reuse. A plain `Resources::new`
graph keeps parser and import requests separate.

The reference document listens in the capture phase for element load events.
The external module fires one. The inline module runs without firing one in
both pinned browsers. A detached dynamic script must retain its original
listener and properties through completion. Rust cases force collection before
and after delivery and check both success and error paths.

Deferred scripts wait for pending parser stylesheets at the end of parsing.
The held-sheet case follows Chromium when a later stylesheet is still loading.
WebKit can begin the deferred list earlier. For a module that was fetched but
has a syntax error, the scheduler reports the exception to the window. Like
Chromium, it also fires load for the external resource.

For an initially empty script with an existing text child, the scheduler
prepares the parent after the first character data edit. WebKit 27.2 runs
this code synchronously. Chromium 160 did not run it in the same fixture.
Later edits cannot start the script again.
