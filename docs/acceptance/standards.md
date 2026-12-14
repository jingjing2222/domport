# Reproducing standards coverage

The [suite selection](../../contracts/matrix/standards.json) fixes upstream
commits, Git trees, inventory hashes and the mandatory paths. The [input
verifier](../../tests/conformance/inventory.mjs) also checks the complete
serialized inputs, including harnesses and supporting files.

| Suite | Upstream revision | Upstream inventory | Selected sources | Required results per OS |
| --- | --- | ---: | ---: | --- |
| WPT | `e5c4503ea1a3be6a9a0b803c1b4782ad2a101b25` | 171,048 paths | 76 | 76 window variants and 1,251 named subtests |
| Test262 | `e4a5a93b463b02653ce963c58c9fabbfaec528d3` | 57,454 paths including 53,999 test sources | 115 | 208 variant completions |

Each inventory includes support files. One Test262 completion checks
normal completion, the specified negative phase and error constructor, or
a single asynchronous completion. Internal assertion counts from Test262
are unavailable. Each WPT subtest name belongs to exactly one selected
window for inventory purposes. Order within a window may vary. The same
name in different windows contributes once to each.

## Audit the inputs independently

From the clean repository root on the pinned reference Mac, restore
dependencies and supply a fresh output path and a dedicated cache path.
Both must be absolute and outside the checkout.

```sh
pnpm install --frozen-lockfile
node tests/conformance/sources.mjs "$sources"
node tests/conformance/reference-inventory.mjs --offline --sources "$sources" --out "$reference"
```

The source command fetches the selected trees and verifies the complete
path inventory. With a populated cache, append `--offline` to that command
as well. Local modifications fail verification. The reference command
uses each browser's real window test harness on a private HTTPS endpoint.
It writes one JSON line per window for Chromium and WebKit, plus a shared
inventory report. It preserves engine-specific assertion failures in each
file. Returning success here establishes that the reference inventories
match the frozen identities. It carries no application or release credit.

## Review a platform run

Follow the [combined execution procedure](../../tests/e2e/full/README.md).
Set `DOMPORT_CONFORMANCE_SOURCES` to the verified cache and
`DOMPORT_CONFORMANCE_OFFLINE=1` to require the cached trees. Capture each
stage in a fresh directory with its exact commit and the prescribed profile.
The standards probes use the real mobile runtime on the pinned simulator
or emulator. The interaction and performance checks require the dedicated
physical phones.

Inspect these records under each platform's `execution/` directory.

* `wpt/` contains the window manifest, original observations and HTTP
  journal. Check the served routes, response statuses, per-file harness
  status, named subtests and independently verified input digest.
* `test262/` contains the full inputs and one raw completion per strict,
  non-strict or module variant. Inspect source hashes, variant order,
  monotonic timestamps, generation and termination reasons.
* Each `result.json` identifies the OS build, runtime binary, upstream
  revision, total and verdict. Each `variants.json` retains the selected
  IDs, failures, exclusions and unsupported cases.
* `checks/conformance/` binds those files to the suite logs and all other
  primary checks. Verify both operating systems with the paired gate.
  Missing evidence, substituted cases, stale commits or an unresolved
  failure prevent acceptance.

The mandatory set covers specified engine features. A clean run supports
claims about that set only. Other upstream tests, arbitrary websites and
unmeasured devices remain outside the demonstrated coverage.
