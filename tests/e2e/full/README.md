# Combined mobile acceptance

The [outer runner](../../../scripts/ci/README.md) records the checkout,
parents, frozen dependency restore and invocation. Run it once per OS
from a clean checkout with a fresh output directory outside the repository.
Keep the checkout on the same commit until the job finishes. For concurrent
jobs give each one its own build directory, OS test targets and loopback
services. Keep caches separate from run outputs.

Each platform needs its pinned virtual target, local SDK, both reference
browsers and the WordPress deployment tools. The iOS role needs a dedicated
`DOMPORT_SIMULATOR`. The Android role uses `ANDROID_SERIAL` for the
test emulator. For a full result also follow the [physical device
instructions](devices/README.md). The handset and the emulator have separate
selectors. Set `DOMPORT_CONFORMANCE_SOURCES` to the absolute directory of
the pinned upstream sources. Set `DOMPORT_CONFORMANCE_OFFLINE=1` only
when both complete trees have been verified locally.

## Execution and recovery

The [schedule](schedule.mjs) dispatches all applicable component tasks.
A single website run covers S02 through S08, including the public CLI,
reference browsers, both mobile hosts and each live and replay pair.
Standalone browser smoke tests cannot enter this lane.
The workspace runs with default features and all features. Repeat
generation compares both the code and the web artifacts with the checkout.

The [ARM64 suite](arm64.sh) runs nine standalone probes on the selected
simulator or emulator. It checks the VM, mount and extension C interfaces,
packaged bundles, Web IDL, framework recursion and recovery, isolation,
network exchanges and versioned document reads. It saves the native outputs,
executable digests, public OTA fixtures and independent framework reference
traces. The [verifier](arm64.mjs) rechecks the raw traces and signatures.
Before fixture builds, it matches the exported `dp_` functions on the Android
library and both Apple archives against every ordinary public C header. An
extra test entry or missing production function fails the build. Pair review
compares those exports, deployed bundle hashes, framework snapshots and
signed resource inventories across platforms. The two test keys are ephemeral.
Linking for an iPhone does not count as running on one.

Have the operator ready for the [interaction tasks](interaction/README.md).
Only the dedicated phone app can provide the submitted observations.
After interaction, keep devices and power conditions stable during the
engine measurements, launch trials and [matched scenes](../../performance/scenes/PROTOCOL.md).
An unavailable target leaves its own checks incomplete. The other
observations remain available for diagnosis.

Each run has an append-only event stream, individual suite logs and
underlying evidence under `execution/`. The nested `run.json` records
component execution. The enclosing run also requires proof construction
and matrix validation. A nonzero exit never authorizes a merge.
The runner preserves partial verdicts and records every missing mode.
Use a fresh directory for a retry. Keep interrupted and failed captures
separate, including trial journals. Never replace one failed measurement
with a sample from a later run.

## Review

Run the paired gate on the exact tested checkout with frozen dependencies
installed. It checks both runner histories, recorded commands, fixture
hashes, native hierarchy and pixel observations, framework behavior,
navigation and OTA traces, device observations, standards completions,
the original measurement rows and all website receipts. It rebuilds
derived evidence in memory and compares it byte for byte. No browser or
device command is dispatched by the paired review. A reviewer must still
inspect the raw records, any earlier failures and required approvals.

The three stages use distinct captures. Only W13 uses the acceptance
branch head. A candidate also records its tested base and PR head. The
final run uses a new checkout of the actual default branch merge commit.

## Regression test selection

Run the [source mutation checks](mutations/README.md) in a separate checkout.
Keep the patches, clean controls, failing assertions, raw logs and resulting
shortlist alongside the full run. The mandatory matrix remains unchanged.
