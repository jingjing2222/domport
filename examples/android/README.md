# Android playground

Run the build from platforms/android with JDK 17, the pinned Android SDK and the included Gradle wrapper.

```sh
./gradlew :domport-android:assembleDebug :domport-android:testDebugUnitTest :playground:assembleDebug
```

With ANDROID_SERIAL set to a dedicated emulator, run examples/android/test-replay.sh from the repository root and supply a new absolute output directory. The script reinstalls only dev.domport.playground on that emulator. It captures screenshots, native UI hierarchies and a private transaction trace. It checks target ID, tap coordinates, one creation, density conversion, preserved object identity, removal and exact fixture hash.

The provisional sample replays three command buffers. It cannot count as runtime or device acceptance. The host source set discovers the native adapters in their independent directories. The runtime sample replaces the provisional session through the createSession factory in platforms/android/runtime/sample when that implementation exists.
