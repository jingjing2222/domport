# Layout and image checks

Run `cargo test --locked --workspace` for the CSS coordinate cases, the same-turn QuickJS assertions, image ownership, and line-fragment tests. The deep-grid test runs a synchronous measurement callback on the originating document stack. This matters on Android because ART validates JNI transition frames against the thread's original stack. Taffy can use a larger stack for recursive solves. The extra stack is bounded at 64 MiB. Excessive depth, track counts or nonconverging measurement requests return a quota error.

The native cases use the same [HTML bytes](assets/layout.html). Each SDK loads the page, measures the same paragraph with its own text API and decodes the PNG from the document. The tests tap the transformed part of the box outside its original bounds, observe an intrinsic image size change from 24 × 12 to 12 × 24, verify view identity, then rotate the device from portrait to landscape and back. Both runs check CSS geometry in the mounted hierarchy. The Android probe runs in a separate app with an activity-local orientation policy. The iOS probe uses an isolated simulator and a private project copy.

The overflow probe clips a red child on one axis and swaps axes with the transformed tap. Android samples four pixels in the real view drawing path. UIKit checks the mounted layer mask and corresponding hit targets. Rust and both native decoders cover negotiation, clearing, invalid mask values and truncated input.

```sh
node scripts/ci/run.mjs task --id W04 --platform ios --sha "$(git rev-parse HEAD)" --out "$OUT/ios"
node scripts/ci/run.mjs task --id W04 --platform android --sha "$(git rev-parse HEAD)" --out "$OUT/android"
```

Use a clean commit, an absolute fresh output location and the repository's pinned development tools. For Android set `ANDROID_SERIAL` to the pinned emulator. Both runners write the tested fixture and native evidence with its digest. A failed decode, missing UI assertion or skipped SDK case fails the run.

## Native handoff

Register the [image backend](../../crates/domport-ffi/src/images/domport_images.h) on the document thread before loading a document. Registration enables optional DPM1 image keys and local 2D transforms for that surface, including replacement documents. Public legacy decoders still reject these fields. Decoded image metadata and byte keys belong to one generation. A host obtains the encoded bytes synchronously on the document thread with `dp_image_bytes`, then releases the returned buffer token exactly once. Only decoded immutable images reach the UI.

Data URLs are decoded locally. An external resource loader supplies bytes via `Document::begin_image` and `finish_image`, or cancels with `cancel_image`. Delivery never starts a network fetch or assigns permissions. A source change invalidates the old request. Images are bounded to 8 MiB of encoded bytes each, 32 MiB encoded per document and 16,777,216 pixels per image and per native transaction. The Android and iOS decoders apply embedded JPEG orientation.

The engine exposes untransformed geometry via `frame` and viewport geometry via `bounding_rect`. Pointer tests invert the full world transform and honor ancestor clips. Native scrolling can keep DPM1 coordinates independent of scroll offsets. Clients consume `layout_parent`, `scroll_ancestor`, `scroll_metrics`, `sticky_insets`, `sticky_offset`, and `scroll_version` to synchronize the same document state.

Use `is_viewport_fixed` when deciding whether to compensate a native view for root scrolling. A viewport-fixed box mounts at the host root. A fixed descendant of a transformed element mounts at that element and follows its scrolling and transforms. This applies even to an explicitly specified identity transform.

## Limits

The supported transforms are 2D affine transforms. Perspective and 3D projections are unsupported. General skew requires Android API 29 or later for a native animation matrix. Earlier Android versions use translation, rotation and scale. This work does not add codecs for formats unsupported by the host, animated image playback, arbitrary filters or a browser fallback.
