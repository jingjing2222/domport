# Native scrolling and input

Run the following from a clean checkout with the P06 toolchains. Use an empty output path. The iOS command creates and removes its own simulator. Android requires a dedicated, booted emulator in ANDROID_SERIAL and refuses to overwrite an existing probe app.

```sh
cargo test --locked -p domport-core -p domport-runtime -p domport-ffi --lib pointer::
sha=$(git rev-parse HEAD)
node tests/scroll/run.mjs --platform ios --stage integration --sha "$sha" --out "$PWD/../w07-$sha-ios"
node tests/scroll/run.mjs --platform android --stage integration --sha "$sha" --out "$PWD/../w07-$sha-android"
```

The shared fixture creates every strip before the first gesture. The OS pans a nested scroll view, then the script changes its offset from a transformed tap. A second swipe starts inertia in the outer viewport. Only after passing the drag distance does a scroll listener occupy QuickJS for at least 200 ms. The harness checks both the independently timed document turn and advancing native frame offsets inside that interval. It verifies the sticky header's location and pixels in the composited screenshots, the original mounted container, and the final offset received by JS.

Position updates and direct input carry a generation and an applied revision. The UI coalesces only adjacent motion samples of the same pointer or scroll view. The document emits an immutable DPS1 plan after ACK and on changes without a mount. A delayed plan cannot rewind a more recent native position. A scroll changes synchronous DOM geometry immediately on the document thread. Scroll notifications run after releasing the DOM borrow. Native taps remain the sole source of trusted click activation.

The tests separately exercise default cancellation, passive and active touch listeners, capture transfer, multiple fingers, pointer cancellation when native panning begins, focus after scrolling, and taps with a position change between down and up. The nonblocking gesture path negotiates panning by CSS touch-action. Legacy cancellation of a compatibility click and the decision to start native panning are separate. The two automated lanes provide simulator and emulator evidence. Physical-device observations belong in the final device suite.
