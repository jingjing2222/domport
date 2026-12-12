# React DOM and Vue on native views

The same four documents run in pinned Chromium, pinned WebKit, the iOS SDK and the Android SDK. The examples in `examples/frameworks` use React and Vue directly. P13's browser bundler emits an ES module from each production entry. HTML embeds the original stylesheet and imports the same entry, application and lazy action modules on all targets. Server markup comes from React DOM's `renderToString` or Vue's `renderToString`. The build checks package versions against `contracts/matrix/sites.json`.

## Run the matrix

Install the locked pnpm packages, pinned Playwright builds and the platform toolchains. Start with a clean checkout and supply new absolute output paths. The iOS runner creates and deletes its own iOS Simulator. Android uses the pinned, running emulator selected by `ANDROID_SERIAL`. The app package is `dev.domport.frameworks` and the runner replaces an earlier copy of that test package.

```sh
pnpm install --frozen-lockfile
output="$(mktemp -d)"
sha="$(git rev-parse HEAD)"
node tests/frameworks/run.mjs --stage integration --platform ios --sha "$sha" --out "$output/ios"
node tests/frameworks/run.mjs --stage integration --platform android --sha "$sha" --out "$output/android"
```

Each runner saves SHA-bound results, raw platform receipts, screenshots, UI hierarchies, browser traces and a digest of every resource. The checked event sequence requires one native transaction and acknowledgement per state, including the initial client mount. At that first mount the right edge of the tooltip already aligns with the button. A correction in a second transaction fails. Real XCTest and Android input events exercise delegation, two updates and exactly two POST requests with distinct bodies. The browser report, QuickJS report, DOM handles and UIKit or Android object identities are checked independently.

For hydration, delay the deferred module while the server controls are live. Enter `preserved` in the mounted editor, then release the module. Check focus and value at the boundary and retain the original controls through both updates. Button activation may change focus according to the platform, so the comparison omits only post-click focus. Individual traces retain that field.

## Document transport and URL integration

Browser references use the loopback HTTP handler exported as `server(fixtures, observe, beforeModule)` by `examples/frameworks/build.mjs`. Call `await build(directory)` to obtain the fixture dictionary. Request `/react-client/`, `/react-hydrate/`, `/vue-client/` or `/vue-hydrate/`. The handler awaits `beforeModule(name)` before sending the entry module. The observer receives resource SHA-256 values and action bodies.

The W06 native fixtures load those exact bytes from a test-only response port. They use the document parser, CSS, QuickJS loader, dynamic imports, ordinary input dispatch, native mount transport and acknowledgement protocol. The test transport serves four supplied paths and a single local POST endpoint. It has no network or extension authority. The editor callback copies the value observed in the native field into the corresponding live DOM control before module execution. This test measures hydration. Full IME handling belongs to W08. S08 must serve these documents through the real URL loader and response policies, using the same resource hashes and deferred module gate.

`framework-fixtures` enables the optional Rust code, header and ABI. The iOS test sets `DOMPORT_FRAMEWORK_FIXTURES=1` while building its staged XCFramework. Android's `-PdomportFrameworkFixtures=<directory>` adds the test APK sources, Kotlin API, assets and JNI entry points. Default host builds omit the Rust fixture transport and ABI, iOS module and Android JNI implementations.

## ARM64 bounds and rollback checks

`tests/frameworks/mobile.sh "$output/cores"` runs the same native probes on a booted `DOMPORT_SIMULATOR` and `ANDROID_SERIAL` with the Rust cross targets and Android NDK linker configured. It checks failed replacement, stale snapshots, repeated hydration, subsequent ordinary document loads, and exact agreement between each ARM64 trace and both reference browsers. The separate UI runs above verify real mounted control input.

On ARM64 debug builds the React layout effect exceeded a 480 KiB QuickJS stack and passed with 512 KiB. The default JS budget is 768 KiB. Native hosts request a 4 MiB document thread to leave headroom for adapter, text and layout frames. Dedicated workers use 384 KiB of JS stack on 2 MiB threads. The probes query the OS allocation on both kinds of threads, trigger excessive recursion, and verify a subsequent calculation in the same realm.

## Hosted development

Use `node tests/frameworks/hosted.mjs --stage integration --platform "$platform" --sha "$(git rev-parse HEAD)" --out "$fresh"` with a new absolute output path. This exercises all four production React DOM and Vue fixtures through the existing SDK harness and both real desktop engines. The macOS runner uses the pinned browser artifacts. Linux uses Chromium and WebKit from the locked Playwright package. Install those browsers before launching the smoke job. Its receipt is explicitly excluded from candidate and release evidence.

Use `run.mjs` for the dedicated lane. It always requires the frozen macOS browser artifacts, including when the target is Android.
