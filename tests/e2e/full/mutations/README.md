# Selecting regression tests with source mutations

The [catalog](catalog.mjs) contains LLM-authored changes to actual implementation files. Each entry names the behavior a user would see, one expected regression test, and the exact change that introduces the defect. Examples include ending Korean composition early, consuming a stale scroll reply, changing the order of CSS layers, and applying a launch confirmation to the wrong release. None of these edits belong in a product branch.

## Reproduce a complete run

Use a clean Mac checkout with the locked Rust and JavaScript dependencies, Python 3, Swift Testing, the Android SDK, JDK 17 and populated Gradle caches. Restore the lockfile and build the development targets once before working offline. Reserve a separate Cargo directory outside the repository. Choose a new output path for every attempt.

```sh
sha="$(git rev-parse HEAD)"
work="$(mktemp -d)"
export CARGO_TARGET_DIR="$work/target"
export CARGO_PROFILE_TEST_DEBUG=0 CARGO_PROFILE_DEV_DEBUG=0
node --test tests/e2e/full/mutations/verdict.test.mjs
node tests/e2e/full/mutations/run.mjs --sha "$sha" --out "$work/results"
node tests/e2e/full/mutations/review.mjs --sha "$sha" --out "$work/results"
```

For a focused investigation add `--group rust`, `--group node`, `--group native` or a comma-separated `--ids` list to the runner. The reviewer requires a full run. During a full run use `--progress` to inspect completed checkpoints. A partial audit exits with code 2. Keep earlier failed attempts.

## How results are established

1. A disposable local clone checks out the exact commit, removes its remote and restores frozen packages offline. Each suite runs unchanged first.
2. One source match is required. The runner saves an ordinary Git patch, makes a private commit with one changed path and runs the identical test command. It then restores the original tree. The temporary commits disappear with the clone.
3. A second clean run must have the same inventory and pass. Missing tests, ambiguous test names, skips, crashes, compile errors, timeouts and unrelated failures cannot establish detection. A mutant must fail the intended assertion with the test runner's expected exit status. A green mutant survives.
4. The reviewer reads the exact source at the recorded SHA, rebuilds the changed Git tree with a temporary index, checks log digests, parses test results again and derives the selection from the accepted failures. Gradle reports are normalized to class, test, totals and exception type. Swift tests run on the Mac and Kotlin decoder tests on the JVM. These checks never install a mutant on a handset.
5. `result.json` lists each outcome and groups related defects under the detecting tests. The greedy selection prioritizes the test covering the most remaining confirmed defects, with a deterministic name tie-break. It only credits the test named by the mutation. Inspect other failures in the same report before changing coverage.

Use the shortlist for quick regression checks. Retain all mandatory unit, conformance, browser, host, device, performance and release checks. The score measures detection of the listed defects only.

## Confirm each selected test on its own

Repeat both commands with `--isolate` and a fresh output directory. The inventory runs once per suite to resolve the expected name unambiguously. Each distinct name then runs alone on the clean source, on each of its independent mutations, and on the restored source. For example, Rust uses the exact test name and `--exact`. Gradle filters the one class and method. The verifier reads each transcript or JUnit report and rejects zero results, extra siblings, wrong names, ambiguous matches and failed controls. A failure in a different test cannot confirm a selection. Checkpoint files and the final result are independent from the original suite runs.

## Check the measuring code

Use a second, empty output directory and add `--instruments` to both the runner and reviewer. This separate catalog mutates only the Android measurement driver, startup and scene verifiers and WordPress replay gateway. It checks whether their existing tests catch renderer changes, a reused process ID, early or late memory samples, unstable display timing, percentile errors, incomplete warmups and replay of an unapproved page. The application score excludes these results. Both catalogs leave the tests and their expected values unchanged.

## UIKit interaction

The UIKit catalog mutates the native hit-test implementation. It creates its own iPhone 17 Pro simulator on the pinned iOS 26.5 runtime and deletes it on exit. The tests run in a clean, detached clone with Xcode. Each mutation has a new result bundle and a method-level transcript. Selection requires agreement between the XCTest result tree and the named Swift Testing expectation failure. The isolated run also requires that the filter execute exactly the intended method. A missing method, a simulator error and a build failure cannot count as detection.

```sh
sha=$(git rev-parse HEAD)
node tests/e2e/full/mutations/run.mjs --uikit --isolate --sha "$sha" --out "$PWD/../uikit-$sha"
node tests/e2e/full/mutations/review.mjs --uikit --isolate --sha "$sha" --out "$PWD/../uikit-$sha"
```

Omit `--isolate` on both commands and choose a fresh directory for the full-suite comparison.

The startup contact mutations run the release benchmark's JVM tests without
installing an application. The runner checks the Gradle task, test filter and
failing method against the JUnit report. A Kotlin assertion must fail in the
named test. Compilation failures and reused task output do not qualify.
The original and restored class digests must match. The mutated instrument
must have a different digest, with the same compiled test class. These checks
exercise input accounting. They do not supply evidence of a physical touch.
