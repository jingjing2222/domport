# Native text layout

`NativeTextBackend` belongs to one surface. Register it on the document thread after `dp_create` using `DomportText.register(handle:)` on iOS or `dp_register_android_text(env, handle)` on Android. Android's consumer rules preserve the Java method invoked through JNI. All measurements run synchronously on that same thread. The host retains the callback and its context until a successful replacement, unregistration, or close. Android uses only JNI local references within each call. A failed document load leaves the old registration and current document intact.

Core Text uses `CTTypesetter` to break paragraphs and `CTRun` to map shaped glyphs back to UTF-16. Android uses `StaticLayout`, ICU visual runs and native run advances. The Android backend shapes at eight subpixels per CSS pixel to preserve fractional widths. Android 31 and newer also expose actual glyph IDs and fallback `Font` objects through `TextRunShaper`. On Android 24–30, the OS supplies the line and cluster geometry, and the glyph and face lists stay empty. Family resolution tries the supplied families in order, then uses the system font. Both OS shapers select fallback faces for missing characters.

## Shared geometry

`Document::text_layout(text_node)` returns the `Rc<ParagraphLayout>` used for the current block. `Document::measure_paragraph` handles independent content such as an editor's provisional text. A `TextPort::measure` caller receives the same line fragments. Unregistered surfaces preserve the original block layout for native hosts without a text backend. Explicit measurements there return `Unsupported`. Once registered, host failures propagate to the caller.

Each line has a paragraph-local frame and baseline in CSS pixels. Its UTF-16 range is half-open. `caret_x` has one entry per UTF-16 code unit plus the final boundary. Paragraph geometry adds affinity at wraps and direction changes. Consumers add the text node's document frame origin to the results of `caret_rect` and `selection_rects`. Subtract that origin before calling `hit_test`. Selections may have several rectangles on the same line. `cluster_at` and `glyphs_at` resolve offsets inside a grapheme to one cluster, including Hangul jamo and joined emoji. A cluster can own zero or several glyphs. `snap` keeps input edits at valid boundaries.

The per-document cache includes text, family, size, width, locale, direction and font revision. A DPT2 backend also keys the cache by weight and italic style. It holds up to 32 entries within an 8 MiB budget. Call `set_font_revision` with an increased revision when a font finishes loading to invalidate cached geometry. Replacing a document starts a fresh cache and leaves old documents unable to reach the callback.

## Measurement packets

Numbers are little-endian. Lengths, indices, directions and counts are `u32`, coordinates are finite `f32`, and the font revision is `u64`. Each string has a byte length followed by UTF-8 bytes. Direction is zero for LTR and one for RTL.

* `DPT1` carries the font revision, size, available width, direction, family, locale, text, cluster count and the end offset of each extended grapheme in logical UTF-16 order.
* `dp_set_text_backend_v2` opts into `DPT2`. After the direction and before the family, read a packed little-endian u16 weight from 1 to 1000 and a u8 italic flag of 0 or 1. Reject other values. The CSS cascade resolves inherited and relative weights, rounds fractional weights to the nearest integer and requests an italic face for oblique styling.
* `DPL1` carries the echoed revision and line count. Each line has x, y, width, height, baseline and a cluster count. Each cluster carries leading x, trailing x, direction, glyph count and a list of `(glyph index, face index)` pairs. The packet ends with a face count and the face names. The face table uses zero-based indices.
* Only `DPT2` requests also accept `DPL2` replies. The latter change the magic and add two little-endian f32 values after each line baseline, before its cluster count. These are the line's top and bottom leading in CSS pixels, accounting for all fonts in a mixed run. Both must be finite and nonnegative. The remaining font box must have positive height and contain the baseline. Layout preserves its ascent and descent when CSS adjusts the line height. A legacy `DPL1` reply keeps the full line geometry and supplies no separate font box.

* A `DPL2` reply may end with one `DPC1` trailer after the face table. This four-byte tag precedes two little-endian f32 values in em units, the selected face's average advance and full horizontal bounds. Both must be finite with `0 < average <= bounds <= 64`. Unrecognized, truncated, repeated and trailing data are invalid. Android reads the selected OpenType face during the existing native run. The engine measures the digit zero through the normal per-document cache for intrinsic editor sizing. Without a trailer, a backend providing separate font bounds uses the measured digit advance.

Both request and reply are borrowed only during the callback. The sink copies the reply before returning. A successful measurement must deliver exactly one reply. `domport_text.h` describes the C lifetime and thread contract.

Use `dp_flush_with_typography` for DPM2 or `dp_flush_with_language` for DPM3. Both production hosts use DPM3 to keep the same inherited language for measurement and display. In Android CSS text, an unknown language uses the neutral locale. A Korean tag can select an installed Korean sans-serif face independently of the device language. Android uses weighted typefaces on API 28 and later, or regular and bold variants on older systems. API 26 and later also request the available weight and italic variation axes. The SDK applies the same selection to the text shaper and the native view.

## Verification

Portable tests validate bounds, malformed and truncated packets, UTF-16 ranges, cache invalidation, lifecycle and callback ownership. Run them with `cargo test --locked -p domport-core -p domport-ffi text::`.

The linked mobile probes use Cargo's development profile by default. Set `DOMPORT_TEXT_RELEASE=1` to link the same probes against release libraries. The emitted log identifies the profile. `DOMPORT_TEXT_HOST_TARGET_DIR` optionally separates the native desktop verifier cache from cross-compiled libraries.

Use a booted arm64 iOS simulator and an arm64 or x86_64 Android 31+ emulator selected by `DOMPORT_SIMULATOR` and `ANDROID_SERIAL`. If no simulator UDID is set, the runner creates and retires its own iPhone 17 Pro on iOS 26.5. Set the Rust and native SDK cross-build environments, including `CC_aarch64_linux_android` or `CC_x86_64_linux_android` for the matching API 24 NDK driver. Each command needs a fresh absolute output directory.

```sh
out=$(mktemp -d)
node scripts/ci/run.mjs task --id W03 --platform ios --sha "$(git rev-parse HEAD)" --out "$out/ios"
node scripts/ci/run.mjs task --id W03 --platform android --sha "$(git rev-parse HEAD)" --out "$out/android"
```

The runner links the actual Rust library into both probes. The Android instrumentation APK uses a disposable key and a unique package and is removed on exit. The iOS probe also builds the device slice. Each probe loads HTML twice, reads layout synchronously after width and font changes, verifies text and its frame in the mount packet, acknowledges the generation and exercises a failed provisional script. The paragraph suite compares selection edges and hit positions against independent Core Text or Android `Layout` queries in two fonts. It checks all cluster edges, fallback faces, mixed scripts, narrow overflow, hard breaks, empty content and reflow. Native font metrics can differ across operating systems. Both must preserve the logical offsets and match their own platform geometry.
