# Physical test sessions

Use a dedicated, unlocked runner with the app developer tools already set up.
Only run after the owner has made it available. The selected build and device
must match the frozen platform matrix. No simulator, emulator or disconnected
device listing can establish a physical result.

Set `DOMPORT_PHYSICAL_RUN` to the exact clean checkout SHA for this session.
Select exactly one `DOMPORT_IOS_DEVICE` or `DOMPORT_ANDROID_DEVICE` in the
private runner environment. Never include those values in a run artifact.
For iOS supply the locally configured `DOMPORT_IOS_TEAM` and, if needed, a
`DOMPORT_IOS_PROFILE` already installed for the randomized application ID.
The builder can pass `iosSigning()` directly to xcodebuild. Keep signing
arguments and build products outside exported logs.

Use `inspectDevice(platform)` before building. It returns a redacted pinned
identity or an unavailable reason. On success, run a fresh app as follows.

```js
const bytes = await withPhysicalApp({ platform, sha, artifact, appId }, async session => {
  await session.launch()
  return session.read(platform === 'ios' ? 'Documents/result.json' : 'files/result.json')
})
```

Choose `dev.domport.<suite>.r<random hex>` with 16–64 random hex digits.
Build an arm64 phone app, signed for that exact ID. Android's local probe
uses an application with run-as enabled, with an optional `activity` argument
(default `.MainActivity`). Test code writes results atomically to the private
container. Never capture system-wide screenshots, keyboards or logs. Do not
copy application signing material, account state, contacts or arbitrary input
into evidence.

The helper verifies that the selected application's ID is unused, installs it
for the duration of the callback and removes only that application in a finally
block. It does not unlock devices, request runtime permissions, configure
keyboards, change accessibility settings or alter other applications.
Keep the device connected through cleanup. A failed install, collection or
cleanup cannot count as success.
