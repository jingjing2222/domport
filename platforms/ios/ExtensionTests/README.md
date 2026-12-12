# Swift extension integration

The linked SDK compiles the checked-in P03 registry through a relative symlink.
Create one `UIKitExtensions` per surface with a host-selected identity, a view
for feedback and an access callback. Pass it as the view's extension provider.
The callback runs again before dispatch and should reflect current app policy
and OS permission. The development probe requires both a debug build and
`allowTestProbes`. Close the surface through `DomportView.dispose()`.

Use the iOS environment described in `../RuntimeTests/README.md` and install
the workspace dependencies with `pnpm install --frozen-lockfile`. From the
repository root run

```sh
out=$(mktemp -d)
node platforms/ios/ExtensionTests/run.mjs --stage integration --platform ios \
  --sha "$(git rev-parse HEAD)" --out "$out/extensions"
```

The suite builds a linked SDK on an isolated simulator and executes the same
P13 script through P08 with ten host or policy configurations. The older-host
and required cases vary the manifest while keeping the JavaScript bytes fixed.
The test records calls from inside the real Swift implementations, verifies the
JS results displayed by the mounted UIKit button, releases delayed replies and
checks post-close isolation. It replays the observed registration table and
call IDs into the separate P00 contract double. It also compiles an optimized
arm64 iOS device object and checks that the probe implementation is absent.

The Swift test writes `extension-events.jsonl` once inside its isolated build
directory. The verifier reads every row in order and checks for missing,
repeated and truncated observations. This keeps system diagnostics from
interrupting the event stream in Xcode's combined console output.

The output includes `extension.xcresult`, `extension.log`,
`extension-trace.json`, installed contracts in `domport.provides.json`, the
original script and manifest, per-criterion observations and `proof.json`
for the P06 verifier. The iOS API returns void. Its invocation cannot establish
whether a person felt feedback. Physical observation remains a hardware check.
