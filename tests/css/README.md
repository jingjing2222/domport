# CSS and DOM integration

Run both the fixed DOM exercises and the real parser and QuickJS checks.

```sh
cargo test --locked -p domport-core style::
cargo test --locked -p domport-runtime loader::style_tests
cargo test --locked -p domport-core -p domport-runtime -p domport-ffi
```

The fixture contains nested articles, relative selectors and inherited theme variables. The reference in `incremental.rs` uses a fresh engine over the same document. It reparses the current DOM stylesheets and computes every connected element independently of the incremental engine's match and dependency caches. The test compares every element after targeted edits and 90 mixed mutation batches. Other checks use explicit expected values for the cascade, script reads, mount output, CSSOM, imports, media and selectors.

## Integration points

* The document owns the style engine for its lifetime. `query_selector`, `query_selector_all`, `matches` and `closest` read the live tree. Their scope node remains fixed throughout the query. Invalid selectors return `PortError::Syntax`.
* Use `Document::computed_style` for layout, `pseudo_style` for generated content and `StylePort::computed` for property reads. `ComputedStyle::get` accepts canonical longhand and custom property names. `property_value` also serializes physical edge shorthands. Resolve remaining percentages against the containing block using `used_length`. The initial block layout consumes the same computed values as the style port.
* Use `Document::inline_style` and `set_style_property` for the style attribute, with an empty priority or `important`. Edit a rule with `Document::styles_mut()?.edit_sheet`. A failed edit leaves the stylesheet intact. Stylesheet mutations never rewrite the source style element. Changing the element text reparses the sheet.
* The HTML parser supplies quirks mode and foreign namespaces. The loader supplies the final URL. The engine observes the first document base and preserves the URL of each stylesheet. The resource scheduler owns authorization, fetch, redirects and load blockers. Attach its approved results with `StyleEngine::attach_link` and `StyleSheet::set_import` at the original owner and import index. A response delivered in reverse order keeps its original cascade precedence.
* Use `set_media` and `set_state` for host preferences and element state transitions. The event integration delivers state changes for affected nodes, including ancestors for focus-within and hover. Link matching exposes only the unvisited state.
* Resolve styles before draining the shared mutation journal. The engine never consumes observer records. If a consumer already drained an interval, the next read safely falls back to a full computation. Selector reads include unsuccessful conditions. An inherited change reuses the existing selector matches unless a selector dependency also changed.
* `StyleStats` separates successful changes, cascade work, rule matching, CSS parsing and full passes. Calling the style and geometry getters on an unchanged document leaves every counter unchanged.

## Scope

The current grouping rules include media queries, feature queries, layers and imports. Font-face and keyframe rules are retained for their respective consumers. These tests do not assert platform text shaping, animation timing, image decoding or Flexbox and Grid geometry. The CSSOM exposes a Rust API for Web IDL bindings. Unsupported at-rules and invalid selectors are skipped during stylesheet parsing. Selector and variable nesting and expanded variable sizes are bounded.
