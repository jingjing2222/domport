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
the actual view before and after reload. The URL and app modes require
the corresponding linked native services. No HTTP prefetch, trust
override or script substitution takes place in the CLI. Use public inputs
or isolated test accounts. The source is packaged inside a temporary
example application. Keep report directories private.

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
