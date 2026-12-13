# Document resource scheduling

Run `cargo test --locked -p domport-runtime --lib resources::tests::` for the
deterministic protocol checks. The P06 entry is `tests/resources/run.mjs`.
The fixtures drive the real HTML parser, DOM, QuickJS realm and CSS engine.
The graph tests isolate the transport and native image-inspection contracts.
They hold individual response bodies and release them in different orders.
The tiny PNG headers in that suite exercise the size callback only. Separate
loopback tests use the real HTTP client. They hold individual sockets, observe
conditional headers and return 304, redirect into a nested stylesheet,
reverse CSS completion, deny CORS and cancel another outstanding request.

## Using the scheduler

Create one `Resources` with the admitted document policy and final page URL,
then call `bind` with the same document's VM. Use `update` with `Parser` after
each parser turn and before preparing a blocking script. Use `Dynamic` after
script and event turns. Use it again on viewport, media or resource changes.
It reads the current connected document and the realm's changed image sources.
It neither consumes the mutation observer journal nor stores a second DOM.

On the document thread call `submit_to` and `receive_from` with the same
document's W11 client. Their callbacks record dispatches and response timings.
Drop the graph borrow before delivering any DOM events. Calling `receive` alone never runs JavaScript. Use tickets
from `script` and `preload` for the matching consumer's `outcome`, `complete`
and `cancel` calls. A second document cannot receive the first document's
bytes. Change the reuse context on response policy changes. HTTP storage,
validation, credentials, CORS, CSP, redirects and integrity stay with W11.

The parser and script scheduler use `pending` and `script_barrier`. Style
imports fill their original CSSOM slots using each response's final URL.
CSS images come from winning declarations, and web fonts from referenced
families. For a font or CSS image notice, consume the immutable response in
the platform adapter and report its result with `finish_asset`. A rejected
font advances to the next source. A successful registration invalidates
cached text measurements. The W04 image adapter handles img elements directly.

For each frame notice, read `frame_info`, allocate a fresh document identity,
and call `admit_child` before loading the child response. Respect the returned
sandbox flags. Report lifecycle completion with `finish_frame`. A data URL or
sandbox without allow-same-origin receives a unique revocable opaque realm.
A normal srcdoc inherits the document origin and uses its embedding base.
Removing the frame or clearing the scheduler revokes that child and its
descendants. Dispatch element load and error notices as separate VM tasks,
after dropping all document borrows. Call `close` on generation retirement
and drain any remaining transport cancellation commands.
