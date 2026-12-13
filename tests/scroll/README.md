# Native scrolling and input

Run the following from a clean checkout with the P06 toolchains. Use an empty output path. The iOS command creates and removes its own simulator. Android requires a dedicated, booted emulator in ANDROID_SERIAL and refuses to overwrite an existing probe app.

```sh
cargo test --locked -p domport-core -p domport-runtime -p domport-ffi --lib pointer::
node tests/scroll/reference.mjs
sha=$(git rev-parse HEAD)
node tests/scroll/run.mjs --platform ios --stage integration --sha "$sha" --out "$PWD/../w07-$sha-ios"
node tests/scroll/run.mjs --platform android --stage integration --sha "$sha" --out "$PWD/../w07-$sha-android"
```

The reference command uses the pinned Playwright Chromium and WebKit browsers. A touchscreen tap on a nested child exercises the same element listeners and expected trace as the runtime test. Each element receives a distinct non-bubbling enter or leave. The comparison excludes the document itself, where the two browsers differ. Tests also cover cancellation and crossing between siblings during capture and release.

The shared fixture creates every strip before the first gesture. A visible descendant explicitly regains pointer handling inside a hidden scroller with disabled pointer events. The OS pans that nested scroll view, then the script changes its offset from a transformed tap. That target extends past the right edge of a box clipped vertically only. Both the pointer and the native click must arrive at the child with the original viewport coordinates. A second swipe starts inertia in the outer viewport. Only after passing the drag distance does a scroll listener occupy QuickJS for at least 200 ms. The harness checks both the independently timed document turn and advancing native frame offsets inside that interval. It verifies the sticky header's location and pixels in the composited screenshots, the original mounted container, and the final offset received by JS.

Position updates and direct input carry a generation and an applied revision. The UI coalesces only adjacent motion samples of the same pointer or scroll view. The document emits an immutable DPS2 plan after ACK and on changes without a mount. A delayed plan cannot rewind a more recent native position. A scroll changes synchronous DOM geometry immediately on the document thread. Scroll notifications run after releasing the DOM borrow. Native taps remain the sole source of trusted click activation.

A bordered panel is scrolled in both axes by script before the first gesture. Diagonal swipes must preserve its nonzero hidden-axis offset and the initial horizontal position of a second pan-y scroller. Native samples and document events check both the drag and deceleration. On a separate, non-scrollable overflow:clip box, the test taps the visible child and its continuation under the border. The OS click and DOM pointer target must agree on both sides of that edge. Five independent pixel samples check all four borders plus the final visible part of its child. UIKit hit tests check the same five points. Android compares the on-screen positions of the viewport and child against the panel and checks the physical scroll offsets. The DPS2 rows carry the padding box origin separately from its size. Child frames stay relative to the border box.

The shared input plan preserves independent clipping axes and only pins fixed boxes whose containing block is the viewport. The tests separately exercise default cancellation, passive and active touch listeners, capture transfer, multiple fingers, pointer cancellation when native panning begins, focus after scrolling, and taps with a position change between down and up. The nonblocking gesture path negotiates panning by CSS touch-action. Legacy cancellation of a compatibility click and the decision to start native panning are separate. The two automated lanes provide simulator and emulator evidence. Physical-device observations belong in the final device suite.
