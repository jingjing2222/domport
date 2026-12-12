# Incremental HTML checks

Run the parser and QuickJS tests from the repository root.

```sh
cargo test --locked -p domport-core html::
cargo test --locked -p domport-runtime loader::
```

The core tests use an actual document and tree builder. They compare the tree and parser-script observations across the whole response, every possible two-part split, and byte-at-a-time input. The loader tests run the same document inside QuickJS and repeat a second split schedule. An emitted mount transaction demonstrates readiness for native application. Actual presentation requires a platform trace.

## Loader integration

1. Construct a fresh `Document::empty` with a new generation and wrap it in `Rc<Vm<Document>>`. Give the same VM to `HtmlLoader::new` with the final URL and optional transport charset. The charset argument is the encoding label. A BOM takes precedence. Without a recognized declaration the default is UTF-8.
2. Attach a token observation port before the first bytes if needed. Feed decompressed bytes through `ParserPort::feed`. The parser owns character decoding and returns `NeedBytes`, `Suspended(point)` or `Complete`. Keep network input queued while suspended.
3. On suspension, inspect `loader.script(point)`. The scheduler owns fetch, policy enforcement, classic and module script decisions, exception reporting and lifecycle. Use `evaluate_classic` only with an approved source at its active point. Queue deferred scripts separately before resuming. Supplying a response to the parser never executes its scripts.
4. An insertion through `write` can suspend at another script. Read `state()` and handle the innermost point first. Resuming a nested point returns to its parent and preserves the unread response. A fragment stays detached until insertion and its scripts stay inert.
5. Cancel obsolete work by document ID. `replace` stages the next loader before closing the old document. Keep the loader with the current realm while the document is active.

`load_local` is limited to trusted, self-contained HTML. Its inline classic scripts can write new markup synchronously. It reports external scripts, modules and import maps as unsupported pending the resource and script schedulers. Doctype, template fragments, foreign namespaces, form owners and duplicate attributes are available as parser metadata. Web IDL exposure is a separate integration.
