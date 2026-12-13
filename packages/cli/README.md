# domport

Use Node 24 and pnpm 11.17.0 in a checkout of this repository. The example
installs the CLI as a workspace executable. Use fresh absolute output paths.

```sh
pnpm install --frozen-lockfile
pnpm --dir examples/rn exec domport codegen --kind all
pnpm --dir examples/rn exec domport codegen --kind all --check
pnpm --dir examples/rn exec domport build --output "$PWD/results/assets"
pnpm --dir examples/rn exec domport compatibility --manifest "$PWD/results/assets/ios/standard/domport.requires.json"
pnpm --dir examples/rn exec domport run --target ios --example standard --output "$PWD/results/ios"
pnpm --dir examples/rn exec domport run --target android --example standard --output "$PWD/results/android"
pnpm --dir examples/rn exec domport compare --input "$PWD/results/ios" --input "$PWD/results/android" --output "$PWD/results/comparison.json"
```

`compatibility` checks required method IDs and versions against the
registration snapshot from each selected target. Pass `--provides FILE`
once per target. Use `--target ios` or `--target android` to restrict the
check. Native permission checks still run at dispatch.

Each run takes exactly one source. Use `--document FILE --base-url URL` for
a local HTML file, `--url URL` for ordinary native navigation, or
`--app ID [--channel NAME]` for a registered app. The example opens the
source, reloads and disposes. The standard scenario additionally taps
the actual view before and after reload. Both hosts wait for the first
presented frame before capturing pixels. The exported trace keeps view
identities, presentation, native input, revision acknowledgments and final
teardown in delivery order. The URL and app modes require
the corresponding linked native services. No HTTP prefetch, trust
override or script substitution takes place in the CLI. Use public inputs
or isolated test accounts. The source is packaged inside a temporary
example application. Keep report directories private.

## Website and navigation checks

Run the integrated S08 suite on the configured iOS simulator and dedicated
Android emulator. These commands use the same S01 URL loader, local HTTPS
gateways and fixture profiles as the native and RN tests. Install the pinned
browser, Docker and mobile toolchains first. Run the two commands sequentially
from the same clean commit with fresh output directories.

```sh
pnpm --dir examples/rn exec domport sites --target ios --paired --output "$PWD/results/sites-ios"
pnpm --dir examples/rn exec domport sites --target android --paired --output "$PWD/results/sites-android"
node tests/e2e/remote/pair.mjs --stage integration --sha "$(git rev-parse HEAD)" \
  --ios "$PWD/results/sites-ios" --android "$PWD/results/sites-android" --out "$PWD/results/sites-pair"
```

The suite exercises multipage navigation, streaming responses, React and Vue
activation, loading order, and six WordPress deployments in both live and
replay mode. The `--paired` option reserves matching loopback origins across
the two runs. A collision fails the run. The default integration mode without
`--paired` uses independent origins for development.

Use `--stage w13`, `--stage candidate` or `--stage main` together with
`--sha COMMIT` for a full verification stage. These modes always use paired
origins. A successful command writes `sites-cli.json` with source and
evidence digests alongside the original `result.json`, observations, traces
and captures. Keep this directory private. The command requires the integrated
site runner and takes no custom trust root, script, URL or account input.

## Deployment integration

`domport ota pack|verify|serve|status|activate --manifest FILE` accepts a
JSON command configuration. Paths are relative to its enclosing directory.
With `@domport/ota` linked, supply `host`, `release` and optional `headers`
as described by that package, plus `directory`, `signingKey`, `publicKey`,
`package` and `announcement` paths. Keep the Ed25519 key files outside the
web directory. Pack creates the DPK and DPC files exclusively. Verify
authenticates the package and announcement and checks their binding.
Serve accepts `tlsKey` and `tlsCertificate` paths and an optional `port`,
publishes the verified pair over loopback HTTPS and needs no signing key.

The recovery integration implements `status({manifest})` and
`activate({manifest})` in `integrations/ota/cli.mjs`, or supplies them in
`dispatch(request, {recovery})`. The argument contains the absolute path to
the host operation configuration. Native recovery owns account scope and
candidate selection. A controller must be linked for these operations.
