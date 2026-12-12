# Web IDL and document execution

Run these from a clean checkout with the pinned workspace tools.

```sh
pnpm install --frozen-lockfile
node contracts/codegen/main.mjs all --check
node tests/webidl/run.mjs --stage integration --platform shared \
  --sha "$(git rev-parse HEAD)" --out "$(mktemp -d)/webidl"
```

The shared runner checks generated Web IDL and native extensions, regenerates both, rejects changes, executes the Rust cases against QuickJS and compiles production React DOM and Vue bundles in its output directory. Each framework mounts and hydrates a counter in a fresh document. The checks preserve the server node during hydration and verify an immediate update after event dispatch. The paired mobile command runs those same functions and the same two files on an ARM64 iOS simulator and Android emulator. Set `DOMPORT_SIMULATOR` and `ANDROID_SERIAL` and run `tests/webidl/mobile.sh`. These executables exercise the engine and mount output. UI adapter checks and framework comparisons run in the separate end-to-end suites.

## Binding generation

`packages/codegen/src/webidl/dom.webidl` is the supported input surface. The compiler parses and validates Web IDL, normalizes signatures with the shared generator conventions, emits direct installer calls and records the interface inventory and input hash. Realm creation pairs those declarations with private implementation methods. Missing methods, invalid inheritance and missing accessors fail during bootstrap. The converter applies arity, integer and string semantics, unions, callback and receiver checks, inherited dictionaries, sequences, defaults, variadics, forwarding and stable object identity. The implemented overloads select by arity. Unsupported declaration kinds and extended attributes fail generation. Regenerate with `node contracts/codegen/main.mjs all`.

## Document-thread integration

* Create one `Rc<Vm<Document>>` per generation. Attach `HtmlLoader` to an empty document before feeding bytes. The loader sets the script base for HTTP and HTTPS, authorizes no external scripts and checkpoints after each parser handoff. DOM writes use the real document. Mutation observers keep a cursor in its shared journal. Call `vm.microtask_checkpoint()` after a separate Rust mutation batch and before any consumer drains the journal. The style engine observes the same changes. A rendering flush cannot stand in for a checkpoint.
* `web::Execution::new(vm.clone())` implements `ExecutionPort`. The caller chooses the eligible classic or module script. Use `HtmlLoader::evaluate_classic` when a parser insertion point is active. Nested document writes reuse the current QuickJS context. They restore the prior currentScript before returning and leave Promise jobs to the outer turn. Use `Execution::execute` for separately scheduled scripts. The script URL supplies the classic filename or module identity. Give distinct inline modules distinct canonical URLs that preserve relative resolution.
* Register only policy-approved final sources via `register_module(url, text)`. Exact and slash-prefix import map entries use `map_import(name, absolute_target)`. Static dependencies, cycles and dynamic import use the same QuickJS module map. The provider has no implicit file or network loader. Missing sources reject. `execute_module` returns `Complete`, `Exception` or `Awaiting(ticket)`. Check an outstanding top-level await using `poll_module(ticket)` after other tasks. An expired or foreign ticket returns `Stale`.
* Use document-relative monotonic nanoseconds for `run_one_task`, `run_tasks` and `animation_frame`. The first runs one ready timer or message, followed by its checkpoint. The second bounds one pump at 256 tasks. `next_timer_ns` exposes the earliest timer deadline. Worker messages arrive through bounded channels and become visible on a subsequent task pump. A host can interleave native input and resource completions between pumps.
* When rendering is eligible, call `animation_frame(now_ns)`, then flush layout and mount. The request list is captured once. Each callback gets a separate microtask checkpoint, so cancellation from a job can suppress a later callback in the same frame. A newly requested frame waits for another opportunity. The host controls render blockers, display scheduling and the native ACK.
* Drive `set_ready_state(ReadyState::Interactive)`, `dispatch_web_event(WebTarget::Document, "DOMContentLoaded")`, `set_ready_state(ReadyState::Complete)` and `dispatch_web_event(WebTarget::Window, "load")` as the corresponding script and resource conditions clear. A transition emits readystatechange once. Use `WebTarget::Node(id)` for individual resource events. Event dispatch is synchronous, including propagation, listener removal and default prevention. Synthetic page events are untrusted.
* Worker entry points require explicit `register_worker` approval for the active HTTP(S) origin. Each thread creates a fresh limited QuickJS runtime, with no document, UI handles or extension grants. Only object graphs copied by this process's QuickJS object writer cross channels. The reader never accepts external bytes. Bytecode, shared buffers and transferable ownership are excluded. A document may run eight worker threads, with 32 queued messages per bounded channel and a 1 MiB per-message limit. Closing the VM drops senders and interrupts running workers without waiting on a document-to-UI round trip.

This targeted suite does not claim the expanded WPT or Test262 counts, actual device UI execution, remote fetch authorization, native scrolling or full framework conformance. Those have their own integration checks.

Document and worker realms share a single structured-data encoder. Capture
copies enumerable own data, invokes an enumerable getter once, and rejects
proxies, symbols, functions, DOM handles and shared buffers. Dense transport
records preserve cycles, sparse keys, boxed primitives, Map/Set membership,
typed views and Error causes. The same captured packet is used for a local
clone, a message port and both directions of a worker boundary. Transfer of
ownership is outside this interface. In the reference run, Chromium preserves
the Error alias and its cause and WebKit does not. Keep both observations and
check the stronger identity invariant in the runtime.
