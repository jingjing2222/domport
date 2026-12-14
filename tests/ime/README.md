# Editing and IME verification

Run each command from a clean checkout with a new absolute output directory. Use the pinned Xcode simulator and Android virtual device from the runner matrix. Android requires an explicit emulator serial in the environment.

```sh
node tests/ime/run.mjs --platform ios --stage integration --sha "$(git rev-parse HEAD)" --out "$RESULTS/ime-ios"
node tests/ime/run.mjs --platform android --stage integration --sha "$(git rev-parse HEAD)" --out "$RESULTS/ime-android"
```

Install the locked Playwright browsers with `pnpm exec playwright install --only-shell chromium webkit`. The embedded VM, Chromium and WebKit execute the same selection probes. Each lane verifies replacements, CRLF normalization, value reassignment and selection direction against the reviewed expectations in `assets/selection.json`. It saves the engine versions and observations alongside the native trace. The hosted tests also cancel a queued edit while a controlled update is in flight.

Each app compares a plain OS control with a mounted control. UI taps change focus, then real UITextInput or InputConnection calls exercise composing text, selection, deletion, and a paste delivered by NSItemProvider or Android receive-content. The tests use synthetic content without altering the system clipboard. The same script runs inside both hosts. It exercises a controlled redraw during composition, a late update during rapid typing, a denied insertion, and a replacement inside a joined emoji. Native state remains authoritative until the active composition ends. A collapsed UTF-16 caret snaps downstream and nonempty replacements expand to whole graphemes, matching the W03 segmentation policy.

The signed-off hardware check and W13 React rerun are separate. The two automated runs record them as unexecuted.

## Physical review

```sh
node tests/ime/build-device.mjs --platform ios --sha "$(git rev-parse HEAD)" --out "$RESULTS/ime-phone"
node tests/ime/build-device.mjs --platform android --sha "$(git rev-parse HEAD)" --out "$RESULTS/ime-handset"
```

The builds target arm64 and use the dedicated dev.domport.imeprobe identifier. The iOS build still needs provisioning and signing. Neither command installs the probe. Have the device reviewer use the approved installation path on the pinned hardware and launch without automation arguments. Record the hardware and OS build, selected keyboard, app SHA and fixture digest separately. Use only the synthetic text below. The test app records entered text locally for comparison.

1. In the plain native baseline field, use the Korean keyboard to enter ㄱ, ㅏ, ㄱ, ㅏ. Check that 각 becomes 가가. Place the caret between the two syllables, delete backward, and paste 한 at the start using the OS paste action. The result must be 한가.
2. Repeat on the blue Domport input. Move focus to the multiline field. Confirm that the joined emoji is replaced by 나 with both neighboring letters preserved. Select **Record observations**.
3. Export Documents/ime.json on iOS or files/ime.json on Android from the isolated probe container. Run `node tests/ime/compare-device.mjs /absolute/path/to/ime.json`. Review the composition ranges and order of beforeinput and input alongside the OS baseline. Retain the independent device record and raw trace for the matrix evidence.

No command in this directory grants a hardware pass. A missing device, disabled keyboard, absent event, changed fixture, failed comparison or missing independent evidence leaves that observation open.
