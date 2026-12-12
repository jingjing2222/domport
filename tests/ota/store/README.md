# Signed version store

The suite signs fresh real DPK1 and DPR1 envelopes with the Node deployment
package. Only the public keys and artifacts leave the fixture function. Run
`pnpm install --frozen-lockfile` first, then use the shared CI task for O02.
The nine process-death cases launch another copy of the test executable,
wait for a named installation event and deliver SIGKILL before any destructors
can run. Each recovery reopens the store and runs verified scripts in QuickJS.

For ARM64 mobile smoke tests, export DOMPORT_SIMULATOR and ANDROID_SERIAL
for a booted iOS simulator and dedicated Android emulator. Run
`tests/ota/store/mobile.sh` with the Rust targets and Android NDK configured.
The two native binaries consume the same freshly signed bytes. The script
compares release identities, index lengths and verified bytes read across
the two filesystems. This does not measure UI presentation or launch latency.

## Trust and lifetime

* Accept the deployment and independent approval public keys, target,
  capability registrations, compatibility and bundled digest from the native
  host. Keep the app-private catalog authentication key out of web storage,
  configuration downloaded with the package and application logs. Use a
  random key held by the native secure key store, stable across upgrades.
* Use a private, non-backed-up directory owned by the app. The authenticated
  catalog detects modification. It cannot defend against restoring a complete
  older snapshot of the sandbox and secure store on a compromised device.
  Keep the native key, the operating system and the hosting binary trusted.
* The fixed staging name is protected by a nonblocking single-writer lock.
  Content and each file hash are checked before publishing the immutable
  file. File and parent directory synchronization precede pointer promotion.
  The previous catalog remains live until the replacement is renamed.
* An entry revalidates only the signed index and host compatibility. Use the
  returned Lease for every nested document and lazy import in that session.
  A read hashes the exact buffer returned to the loader and never falls back
  to an unrelated release. Shared locks prevent reclamation while an old
  document still uses the file. Keep cache keys partitioned by lease digest.
* The candidate remains staged until a successful activation calls promote.
  Explicit startup failures may quarantine its digest. Routine exit, timeout
  of an update and backgrounding never authorize quarantine. The application
  lifecycle adapter owns that distinction. Never log keys or package bodies.
* A lower version requires a valid DPR1 approval for those exact releases
  and an independent key. Data schema compatibility covers all retained slots
  and still-running older documents. A version number cannot be reassigned.
  The high-water record survives approved rollbacks, GC and binary upgrades.
