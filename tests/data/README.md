# Controlled network and storage checks

Run `cargo test --locked -p domport-runtime --test data -- --nocapture` from the root with Node and OpenSSL available. The suite starts two local TLS sites with a short-lived test CA. It tests redirects including credentials, CORS and CSP enforcement, MIME, integrity, streaming, truncation, cache validation, cookies, URL and session history, persistent storage, rollback and document retirement.

The web fixture executes in QuickJS. It installs and restarts a service worker, attempts a failed replacement, then takes the transport offline. A subsequent document must read the cached response and the worker's IndexedDB record without an active installer. Cross-origin, cross-account and installed-app requests must fail offline. A retired response cannot mutate the replacement or complete a JS callback.

Use `tests/data/mobile.sh` with a booted `DOMPORT_SIMULATOR`, an emulator in `ANDROID_SERIAL`, and both ARM64 Rust targets configured to repeat the same cases on both platforms. Android reverse ports and the temporary probe are removed on exit. The test root only belongs to the test profile.

## Coverage boundaries

The worker runs in an isolated QuickJS realm for each installation or fetch event. Its lifetime includes event promises, network completions, timer tasks and microtasks. The tested worker scope is same-origin GET interception with cache and IndexedDB persistence. This harness does not certify background push, sync, notification delivery or every IndexedDB cursor and index operation. The pinned conformance inventory and device acceptance runs are separate evidence.
