# Native extension contracts

Run `pnpm codegen native` after editing a `packages/<package>/specs/<feature>.domport.ts` source. Run `pnpm codegen native --check` in CI. The shared entry point loads this generator separately from Web IDL. The root workspace supplies the pinned TypeScript compiler. Package consumers need only the generated ESM, declarations and `@domport/client`.

The compiler reads one exported capability interface per file, a type-only `NativeResult` import, and local data type declarations. See [haptics](../../../haptics/specs/haptics.domport.ts) and [a typed test contract](../../../../tests/codegen/native/fixtures/round-trip.domport.ts). Each required positional parameter has an explicit type. Results use `Promise<NativeResult<T>>`, including `void` for operations with no payload. Accepted values are strings, booleans, finite double-precision numbers, string literal enums, records, arrays, optional fields and explicit nulls. Use string IDs for arbitrary integers. A missing field differs from a present null. This initial host ABI supports `@thread ui`. The document thread enqueues UI work and settles the promise asynchronously. The generated native protocol is synchronous on that UI thread.

## Compatibility and registration

The versioned [ID ledger](permanent-ids.json) is reviewed separately from generated outputs. Assign a permanent nonzero method number. For compatible additions increment the minor version and append new method entries. Use `ledgerEntries(contracts)` to inspect new signature hashes. Keep historical entries and add retired method numbers to `retired`. Never replace the ledger wholesale. A breaking change requires a new major version. The generator checks argument names and types, result schema, scope, thread, visibility, targets and method identities.

The generated [catalog](../../../../generated/extensions/capability.json) lists possible methods. It does not grant access. Only callbacks on a platform's actual registered implementation count. Swift and Kotlin expose `registeredMethods` and reject duplicate and production probe registrations. Pass the registered raw values on Swift or registered slot names on Kotlin to `writeProvides(path, catalog, target, slots, options)` in [registration.mjs](registration.mjs) to write `domport.provides.json`. Enable `allowTestProbes` only in test hosts. Android's `registerWithJni` calls the JNI method declared in [domport_jni.h](../../../../generated/extensions/android/domport_jni.h). The host owns the registered registry's lifetime. This package neither loads the library nor performs JNI operations at import.

## Trusted bundle invocation

P13 builds a single ordinary browser IIFE with no OS checks. A missing method resolves as unsupported, even for installed packages. P08 may evaluate the IIFE only for an authorized document inside a fresh realm, with exactly the lexical parameters in the host build's [allowlist](../../../../generated/extensions/grants.json), in its recorded order.

```js
(function (__dp_domport_android_probe_v1_m1, __dp_domport_haptics_v1_m1, __dp_domport_ios_probe_v1_m1) {
  "use strict"
  // The complete trusted IIFE goes here once.
})
```

Take parameter names from the host's generated allowlist. Ignore parameter names supplied by web content. Supply one value per slot. Missing implementations get `undefined`. A permitted method receives a callable already bound to one surface, generation, method and handle. Its arguments are direct VM values. Its return value is a promise of `NativeResult`. A successful void result uses `{ status: 'ok', value: undefined }`. Its `isSupported()` property is a synchronous, non-prompting function. An incompatible or denied implementation may be represented by a bound function that only resolves the corresponding result, with no native dispatch. Use neither a shared global registry nor a capability string dispatcher. Access a binding lazily on each invocation or support query. Never bind grants for ordinary remote pages, untrusted frames or replacement realms. Do not pickle, stringify, cache or coalesce requests.

The host must validate the bound handle, active generation, principal, version, target, input, scope and current permissions at dispatch. Use the Rust method table and argument checks before queueing the generated UI handler. Validate results before delivery. Settle exactly once by generation and request ID. Cancel or discard work on document replacement. The result adapter masks exceptions. Host implementations must return stable domain error codes and avoid exposing native details.

## Checks

Run `node tests/codegen/native/verify.mjs` with Rust, Swift 6, JDK 17 and `JAVA_HOME` configured. The script builds the checked-in outputs, then exercises generated record conversion, method registration, native dispatch and the JNI boundary using isolated test handlers. The Kotlin compiler resolves from the pinned Gradle cache or the workspace's Gradle wrapper. Individual CI lanes can append `typescript`, `rust`, `swift` or `kotlin`. Run all four for a complete generator check. Append `mobile` to compile the checked-in bindings for iOS, Simulator, Android DEX and Android arm64 JNI. This requires Xcode and `ANDROID_HOME` pointing to the pinned SDK and NDK. These checks do not test physical haptics, device permissions or a production document.
