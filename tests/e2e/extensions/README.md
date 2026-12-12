# Shared extension acceptance

Run from the repository root at a clean commit using the pinned dependencies and target tooling. Set `ANDROID_SERIAL` to the isolated matrix emulator. The iOS runner creates and removes its own simulator.

```sh
sha=$(git rev-parse HEAD)
out=$(mktemp -d)
node tests/e2e/extensions/run.mjs --stage integration --platform ios --sha "$sha" --out "$out/ios"
node tests/e2e/extensions/run.mjs --stage integration --platform android --sha "$sha" --out "$out/android"
node tests/e2e/extensions/run.mjs --sha "$sha" --ios "$out/ios" --android "$out/android" --out "$out/pair.json"
```

Each target rebuilds the same web entry and checks the emitted assets byte for byte. The platform SDK runners launch fresh real hosts and exercise the generated implementations. They also check that test probes are absent from production builds. The shared audit consumes every native event in order. It checks method, argument size, receiver, request identity, reply payload, document generation, main thread, registry, close, and the label mounted from JS.

Both hosts import the bundle with zero calls. The full registration dispatches two selection requests and the local probe. The foreign probe resolves unavailable. The production registry drops both probes. Optional missing and incompatible features still permit entry. Required failures preserve the prior document. Permission and policy denials prevent implementation calls. A grant revocation cancels three calls and a document replacement retires three outstanding requests. Each scenario offers duplicate late replies and checks for zero late deliveries. The audit also rejects 23 deliberate mutations of each captured trace. The paired check reopens both proofs, compares byte and manifest identities, and validates required contracts against both actual registries.

`result.json` references the P06 proof. `native/` holds the original target artifacts. `audit.json` records the checked outcomes and rejected negative controls. Simulator and emulator evidence measures API invocation. Physical vibration remains explicitly unobserved.
