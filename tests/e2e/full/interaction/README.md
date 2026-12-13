# Physical interaction review

Run on the pinned test devices with the platform's Korean two-set keyboard
and VoiceOver or TalkBack available. The app never installs or switches a
keyboard, toggles assistive services, reads a clipboard or changes a global
setting. Reserve the foreground for this review. The device owner controls
any system prompts. The driver stops short of a pass on missing hardware,
an unavailable screen reader, cancellation, or an incomplete observation.

Follow [the hardware setup](../devices/README.md) and select a fresh absolute
output directory. Use the current clean commit and the matching matrix stage.

```sh
node tests/e2e/full/interaction/run.mjs --platform ios --stage w13 \
  --sha "$(git rev-parse HEAD)" --out "$OUT"
```

Use `--platform android` for the Galaxy. The app is installed under a
new ID, removed at the end, and has a 15 minute review window. The output
contains fixed fixture vocabulary indices, selection and composing offsets,
control states and geometry. It excludes screenshots, keyboard suggestions,
unknown input strings and personal device identifiers.

1. Follow the top prompt. In the native reference field, enter ㄱ, ㅏ, ㄱ, ㅏ
   using the system Korean keyboard. Check the displayed progression
   ㄱ → 가 → 각 → 가가 and tap **Check 가가**. The app ends composition,
   deletes the first syllable, pastes a fixed 한 via a local content provider,
   then inserts a and b while a document update is delayed. Repeat in the
   blue ordinary DOM field and the blue controlled React field. Let the app
   move focus to the green textarea after each sequence.
2. Use direct touch for this scene. Drag once on green. Flick upward in the
   orange inner panel and wait for momentum to stop. Tap the orange panel
   twice as two separate taps. Tap the center of the blue rectangle. Finish
   with a short, quick upward flick starting on the pale stripes. Keep the
   finger travel below 170 points so inertia reaches the long JS turn.
3. Tap **Check extensions** once. Report whether you felt the selection
   feedback. The trace keeps your answer separate from the two native
   method invocations and any OS return value.
4. Use VoiceOver or TalkBack to find **Your name** in **Reader list**.
   Enter just 7. Activate **Save reader**, then **Save again**. Check that
   the status changes and confirm use of the spoken service in the app.
   The exercise records the native accessibility hierarchy before and
   after the display change and checks focus retention and both actions.

For a developer check, use `--mode compile` to cross-compile or
`--mode rehearsal` to run both editor scenes with platform text APIs on
a pinned simulator or emulator. The latter runs the real document,
rendering and edit synchronization code. It cannot establish physical IME
or screen reader use. Both modes return exit 2 with an UNEXECUTED physical
result. Exit 1 means a build, execution or evidence check failed. Only a
complete physical result validated for all eight criteria returns exit 0.

```sh
node --test tests/e2e/full/devices/*.test.mjs tests/e2e/full/interaction/*.test.mjs
```

## Android automatic checks

With a clean W13 checkout use `--mode android-auto` on the pinned emulator.
For the pinned Android handset, select the physical runner as in the hardware
setup, leave the launcher in front and use `--mode handset-auto`. Both modes
run only in W13. They never turn on an accessibility service or select an IME.

The app drives its own InputConnection, nested scroll views, transformed
targets, haptic extension and accessibility node provider. Touch events
are dispatched within the test app. Every generated motion sample has a
fixed time and position. The trace includes sample counts and actual delivery
lag. Scroll motion, JS stalls and frame observations use the device clocks.
Two calls may generate brief physical
feedback. There is no system input injection or operator confirmation.
The temporary app is removed at the end.

Read `interaction/status.json` and `interaction/automated.json`. A successful
diagnostic has `automation.status` equal to `PASS`. The primary result remains
`UNEXECUTED` with exit code 2. An assertion failure exits with code 1. Attribution
to a real keyboard, perceived haptics and screen reader use needs the full
operator review above.

## Simulator interaction

Run `node tests/e2e/full/interaction/run.mjs --mode simulator-auto --platform ios --stage w13 --sha "$(git rev-parse HEAD)" --out "$NEW_DIRECTORY"` on the pinned Mac with an absolute, unused output directory. The runner creates a temporary iPhone 17 Pro simulator and checks its OS build and test identity using the Xcode result bundle. It deletes that simulator after the run.

The test uses marked text on the UIKit reference field, the plain document and controlled React. XCUITest then performs the nested scroll gestures and taps the feedback button. The app invokes the native accessibility actions on the original UIKit elements before and after flattening. The resulting trace must pass the same editor, scroll, accessibility and extension checks as the physical run, except for human observations. The status file records the driver and native trace separately. A passing diagnostic still exits 2 with `UNEXECUTED` for physical interaction. It never confirms a keyboard session, felt vibration or VoiceOver use.

To test the software keyboard separately, use `--mode simulator-keyboard` instead of `--mode simulator-auto` with a fresh output directory. Only the temporary simulator uses the Korean two-set layout. The XCUITest taps ㄱ, ㅏ, ㄱ, ㅏ on the visible keys for each field. The app records whether the active input language is Korean and checks the transition from 각 to 가가 on the native reference, plain document and controlled React field. A missing key, inactive layout or incorrect transition fails this diagnostic. The marked-text exercise cannot serve as a fallback. This mode is limited to W13 and leaves the physical result unexecuted.

In the pinned iOS 26.5 simulator the two-set keyboard made four immediate replacements. UIKit returned no marked range, and the UTF-16 caret offsets were 1, 1, 1, 2. This diagnostic checks the same native offsets, exact beforeinput and input history, and the absence of synthetic composition events. Run both simulator modes on the same commit. The marked-text test still requires a real nonempty range and composition updates. Keep the two results separate.

## Korean Gboard on a disposable Android emulator

Use a dedicated `domport-ime` AVD with the pinned Google ARM64 Android 16
image, a 1080 × 2424 portrait display at 420 dpi, Gboard
`15.1.08.726012951-preload-arm64-v8a` and the default keyboard height.
In Gboard settings add Korean (두벌식), then switch to that layout using the
globe key. Do not add accounts or personal data to this AVD.

```sh
ANDROID_SERIAL=emulator-5596 node tests/e2e/full/interaction/run.mjs \
  --platform android --stage w13 --mode android-keyboard \
  --sha "$(git rev-parse HEAD)" --out "$OUT"
```

Choose the serial of that AVD. The driver verifies its name, image, display
and installed IME. It checks the launcher before installation. Before each tap
it checks the foreground activity, IME subtype and both visible key shapes.
The driver reads the test display in memory and retains only two key mask
digests. The default keyboard theme and unmodified layout are required. Only Gboard produces the Korean text. Each
field needs four keys (ㄱ, ㅏ, ㄱ, ㅏ), caret offsets 1, 1, 1, 2 and composing
ranges [0,1], [0,1], [0,1], [0,2]. Both document fields must dispatch
trusted composition and input events before subsequent automated edits.
The app records fixed value IDs, ranges and keyboard metadata, never arbitrary
text. The driver and app trace are written separately. Check
`interaction/status.json` for `automation.status`. Success still exits 2
because physical interaction, TalkBack use and perception of vibration are
unverified. Never run this diagnostic against a handset.
