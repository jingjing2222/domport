# React Native document example

Follow the commands in `packages/cli/README.md` from the repository root.
Use the project Rust targets and pinned Android SDK and Xcode tools in
`contracts/matrix/runners.json`. The host-specific dependencies are
React Native 0.89.0, React 19.3.1, Metro 0.88.2 and Hermes 260318099.0.9.

* Android requires an isolated registered emulator in `ANDROID_SERIAL`,
  JDK 17, SDK 36 and CMake 3.22.1. Keep the SDK NDK 27.1.12297006. The
  example's RN app module additionally uses NDK 29.0.14206865 for fbjni
  C++ runtime symbols and Kotlin 2.3.21 for the pinned RN AAR metadata.
  The example signs a debuggable test APK with the Android debug key.
  It disables Metro development support and reads its private trace via
  `run-as`. The runner checks emulator identity, foreground activity and
  a fresh package namespace before tapping.
* iOS requires the iPhone 17 Pro iOS 26.5 simulator runtime and Ruby with
  `xcodeproj` 1.28.1. Set `DOMPORT_RUBY` to the Ruby executable if needed.
  A fresh simulator is created and removed by default. For a dedicated,
  booted test device set `DOMPORT_SIMULATOR` to its UUID. The runner
  verifies hashes before extracting the pinned RN and Hermes release
  frameworks. `DOMPORT_RN_CACHE` optionally stores their tarballs.

The CLI builds a production Metro bundle for the host controls. It places
the untouched standard web script in a local HTML document. Both native
apps use their regular document runtime. The toolbar displays the mount
generation and two controls. The standard test records native tap targets,
synchronous web width reads, view identity, committed frames, acknowledgments,
shutdown, screenshots and view hierarchies. Pixel comparisons prove the
blue rectangle was visible and changed width on each tap. The mount label
alone cannot prove presentation. The host-specific Metro output differs,
while the embedded HTML and web script hashes are shared.

For the integration lane run `node tests/cli/run.mjs --stage integration
--platform ios --sha "$(git rev-parse HEAD)" --out "$PWD/results/rn-ios"`
and repeat with Android and its own output. The lane checks an empty,
separately populated Git index, removes generated files there, regenerates
them through the installed CLI, and requires a clean diff. TypeScript
checks the exported host API and example calls under strict settings with
third-party generated declaration files excluded from library checking.
