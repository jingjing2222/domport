# Domport contracts

Use the pinned tools in [matrix](matrix/). Install Rust 1.96.1 and libclang, Node 24.18.0 and pnpm 11.17.0. Run these commands at the repository root.

```sh
pnpm install --frozen-lockfile
cargo fetch --locked
pnpm contracts
contracts/checks/abi.sh
cargo clippy --workspace --locked --all-targets -- -D warnings
```

On macOS, set DEVELOPER_DIR to the active Xcode developer directory and LIBCLANG_PATH to its Toolchains/XcodeDefault.xctoolchain/usr/lib. SwiftPM and Android projects start under scaffolds/platforms. Use swift test in the iOS project. Use ./gradlew :domport-android:assembleDebug :domport-android:testDebugUnitTest in the Android project with JDK 17 and SDK 36. Unlinked services explicitly return unsupported.

## Ownership and integration

The lead owns contracts, root manifests, locks and integration declarations. Move a scaffold with git mv on its first implementation branch, keeping its module entry points. Move scaffolds/domport-core to crates/domport-core in P01, runtime in P02 and ffi in P07. Update the workspace member and dependency paths together. The depth stays fixed. A workspace dependency resolves a peer before or after its move. Move the Swift and Android projects to platforms in P04 and P05. Move each npm package from scaffolds/npm to packages on first use and refresh the workspace lock. Do not leave a second copy. Implement native and Web IDL generators under packages/codegen/src/native and webidl. Each index.mjs exports generate as defined by [schema.ts](codegen/schema.ts). The common entry point runs both and passes --check through. Use the shared normalization and diagnostic helpers.

Each module has its own registration file. The document thread owns the only mutable document and VM. Borrow a DocumentPort only for the duration of a native operation. Release it before any JS call. Snapshot event paths, handle removed listeners, and dispatch callbacks before cancelable defaults. Network, font, image, file and release workers return scoped data to the document thread. UI callbacks never synchronously await a document that awaits the UI. Each request ID is unique across resource and navigation work for a surface lifetime. Replacement commits advance generation and revoke all previous callbacks. Ports without implementations fail closed. The test-ports feature is for tests only.

## Mount transport v1

[domport.h](include/domport.h) defines the C ABI and generates Rust declarations. A surface is not the same as an opaque handle. App and URL requests are separate from committed document generations. Document root view 1 already exists. One unapplied batch is allowed per surface. Record the latest visual target while waiting. Advance to a successful ACK only. After discard, compute the diff again against the actual known revision or require a resync. Never apply a partial transaction. Buffer return and ACK are independent. Use generation, applied revision, surface, view, CSS coordinates and monotonic time for taps.

DPM1 uses packed, little-endian fields without implicit alignment. A header has ASCII DPM1, a u32 operation count, then four u64 values for surface, generation, base revision and target revision. Every operation starts with a u8 tag and u64 view ID.

| Tag | Operation | Following data |
|---|---|---|
| 1 | create | u8 kind followed by props |
| 2 | insert | u64 parent, u32 child index |
| 3 | update | props patch |
| 4 | move | u64 parent, u32 index after detaching |
| 5 | remove | None. Detach and retain identity. |
| 6 | destroy | None. Release a detached view. |

Kinds 1 through 6 are box, text, image, editor, button and scroll. Props start with a u8 mask. In bit order, bit 0 adds four finite f32 CSS pixel values x, y, width and height. Bit 1 adds a u32 unpremultiplied sRGB value 0xRRGGBBAA. Bit 2 adds u32 length and UTF-8 bytes. Unset bits preserve existing properties. Reject unknown bits, tags, invalid lengths, dimensions below zero, invalid references, malformed UTF-8 and trailing data. Round each absolute edge to the nearest physical pixel, halves away from zero, then subtract edges for size. Use one point per CSS pixel on iOS and one dp per CSS pixel on Android at default zoom. The three independent binary fixtures correspond to the JSON transactions in order.

### Optional layout properties

Calling `dp_enable_clipping` after `dp_enable_layout` and before the first document separately enables property bit 6 on boxes. After the other enabled fields, read one byte. Values 1, 2 and 3 clip the horizontal axis, vertical axis or both. Zero restores visible overflow. An absent patch preserves the prior mask. Reject other values and clip updates on non-box views. Layout-only clients and original DPM1 clients receive their existing encodings.

A surface that successfully registers [the layout backend](../crates/domport-ffi/src/images/domport_images.h) also accepts bits 3 and 4 in DPM1 property masks. All other surfaces retain the original encoding above. Bit 3 adds a little-endian u64 image key in the range 1 through 2⁶³ − 1 on an image view. An update may use zero to clear the previous image. Resolve keys on the document thread against the batch generation and release the returned buffer token exactly once after copying or decoding. Bit 4 adds six finite little-endian f32 values in CSS matrix order a, b, c, d, e, f. The transform already includes the CSS origin and is relative to the box's top-left corner. Translation values use CSS pixels. An identity matrix resets an earlier transform. Both decoders reject every remaining unknown mask bit.

## Sources, policy and evidence

App entry pins the first verified compatible candidate, stable or bundled release. A missing release requires acquisition first. A signed manifest covers the complete [host schema](host.ts), with relative file paths and an approved origin. Use Ed25519 over deterministic manifest bytes, SHA-256 for assets, monotonic sequence per app/channel and explicit rollback approval. Serve only listed read-only static GET resources. Dynamic requests, new origins and explicit URLs use normal web policy without extension privileges. Never treat a remote manifest as a grant. Recheck registration, version, bound handle, current generation, principal, scope and OS permission for every call. Cancel pending replies and subscriptions on close. A mount, visible body, initialization result and first input are separate observations. Check for updates after visible content. Only promote after presentation and initialization. Confirmed startup failure quarantines the candidate. Background and close do not imply failure.

The matrix fixes the selection and thresholds before testing. Record each run with commit, runner, build, fixture digests, command, status, raw trace and log location. Host traces follow Observation in host.ts. Use decimal strings for 64-bit values across JS/JSON. Keep monotonic clocks local to the runner. Record live and replay independently per case. Never store credentials. Missing devices, observations, variants, matched baselines, or skipped checks block the final merge. A contract double, WebView, browser, mock frame or simulator cannot supply physical hardware evidence.

### Optional text fonts

Calling `dp_flush_with_fonts` from [the text backend header](../crates/domport-ffi/src/text/domport_text.h) opts that flush into property mask bit 5. Ordinary `dp_flush` keeps its original encoding. The field applies only to text, button and editor views. In little-endian order it carries a u64 revision, f32 CSS size from 0 to 16384, u32 UTF-8 byte length from 1 to 4096 and that many bytes of family name. The size must be finite. Reject embedded NULs, invalid UTF-8, unknown mask bits and truncated data.

The upper 32 revision bits identify a nonzero document scope. A zero lower half uses system fallback families. A positive lower half requires a registered face in that scope. Resolve on the document thread and retain the immutable native face through presentation, including during a provisional navigation. Drop registry entries on retirement. A persisted page retains its registry during suspension.

### Optional text foreground

`dp_flush_with_text_styles` includes the font negotiation and opts into property bit 7 on text, button and editor views. Read one little-endian u32 containing unpremultiplied sRGB `0xRRGGBBAA` after any other fields. A color of zero is fully transparent. An absent field preserves the prior foreground. A reset to the initial CSS color transmits opaque black. The document resolves inherited text colors before mounting. Apply the value directly to the displayed text, including a title on a button. Reject malformed packets and foreground updates targeting other view kinds before committing any operation.

Use the same flush entry point throughout the surface lifetime. The existing `dp_flush` and `dp_flush_with_fonts` entry points never emit bit 7. Image, transform and clipping negotiation remain independent.

### Optional typography

`dp_flush_with_typography` explicitly selects DPM2. It retains the DPM1 header layout, operations, mask and field order from `dp_flush_with_text_styles`. Its four-byte magic is `DPM2`. When bit 5 is present, read a packed little-endian u16 weight from 1 to 1000 and a u8 italic flag of 0 or 1 immediately after the font family. Reject other values before applying any operations. Revision zero selects an unscoped system family. All other revisions require a nonzero document scope. An absent bit 5 retains the previous font. Registering a [DPT2 measurement callback](../tests/text/README.md) is a separate opt-in. Existing measurement and mount entry points keep their original packet formats.

`dp_flush_with_language` selects DPM3 for the lifetime of a surface. Following each DPM2 bit-5 style, read an unsigned byte length and that many ASCII language bytes before clipping and foreground. A zero length clears a previous language. A patch without a font preserves it. Nonempty tags contain hyphen-separated subtags of one to eight letters or digits, with only letters in the first subtag. Reject malformed packets before applying the batch. The document resolves the nearest HTML `lang` attribute for both measurement and display. An empty, oversized or unrepresentable HTML value resets the effective language to unknown.
