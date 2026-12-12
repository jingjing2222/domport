# Shared browser examples

From the repository root, install the locked dependencies and verify the two checked-in builds.

```sh
pnpm install --frozen-lockfile
pnpm exec tsc -p examples/web
node examples/web/build.mjs --check
node --test tests/bundle/build.test.mjs
```

Run `node examples/web/build.mjs` to regenerate the assets. Add `--deploy <directory>` to write the same bytes under `ios` and `android`. Either option can be combined with `--check` to prevent any changes to the repository's assets. Build output lists the example name, JS SHA-256 and manifest SHA-256.

- [Standard DOM](standard.html) loads the [original P00 input](../../contracts/fixtures/render.js) byte for byte. Its only dependency is a DOM. Tapping the blue box changes its width from 300 to 200 CSS pixels.
- [Optional extensions](extensions.html) bundles the [P00 imports](../../contracts/fixtures/extensions.ts) and [button](extensions.ts) together. Tapping the button or calling `await checkExtensions()` invokes haptics twice and both probes once. The result map uses `h1`, `h2`, `i` and `a`. The page shows each status and stores the map in `extensionResults`. The probes are for test hosts only. Without native registration each operation returns `unavailable` with reason `unsupported`.

The HTML pages use ordinary classic scripts and never fetch a manifest. An ordinary document or server-rendered page can use its original URL and HTML with no build step. Only a trusted app entry may pass requirements to the document host. Deployment does not authorize any calls.

## Builder

`bundle(entry, options)` from [bundle.mjs](bundle.mjs) accepts a JS or TypeScript entry, including JSX or TSX. It returns `code` and `manifest` byte arrays, `inputs`, `requirements` and the script's `sha256`. By default esbuild emits one browser IIFE shared across targets. The `classic` option preserves a standalone JS fixture after checking its dependency graph and classic syntax.

The plugin checks both the retained inputs and the generated lexical method identifiers after tree shaking. Every retained capability defaults to optional. For example, `bundle(entry, { required: ['domport.haptics'], provides: [ios, android] })` requires a compatible linked implementation on each target. Use the actual [registration snapshots](../../packages/codegen/src/native/README.md). Set `targets` for single-platform products. Explicit manifests can be checked by `validateRequirements(manifest, { targets, provides })`.

## Device and browser checks

With the pinned Chromium and WebKit browsers installed via Playwright, run `node --test tests/bundle/browser.test.mjs`. Its reference URLs are fulfilled from local bytes to keep the test isolated. Network integration has separate coverage.

Set `DOMPORT_SIMULATOR` to a booted arm64 iOS simulator UDID and `ANDROID_SERIAL` to a running arm64 Android emulator. With the Rust cross toolchain and SDK environment configured, run `tests/bundle/mobile.sh`. It stages each example once, deploys the files, executes QuickJS with the real DOM on each OS, and compares SHA-256 values computed there. This exercises the empty registry and document thread. UI mounting and native handler delivery are covered by separate end-to-end tests.
