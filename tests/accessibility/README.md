# Native accessibility verification

Use the pinned SDKs, a clean checkout and an unused absolute path for each command. Android requires the serial of the designated virtual device. The iOS runner creates a disposable simulator and removes it when the run ends.

```sh
node tests/accessibility/run.mjs --platform ios --stage integration --sha "$(git rev-parse HEAD)" --out "$RESULTS/access-ios"
node tests/accessibility/run.mjs --platform android --stage integration --sha "$(git rev-parse HEAD)" --out "$RESULTS/access-android"
```

Both hosts run the exact same script and inspect real UIAccessibility objects or AccessibilityNodeInfo objects. Each trace records names, roles, hints, states, values, traversal order, screen rectangles, focus and accepted actions. The test types Mina, saves twice and advances a slider. Saving removes the action's backing view through display contents. Its logical identity, focus and action must remain intact. The probes also reject disabled actions and a callback after disposal. The mixed Korean, English and Hebrew line must retain the measured W03 visual fragments. Native screenshots, hierarchies and execution logs accompany the trace.

Assistive focus belongs to the host. Focusing an item for reading never gives the page DOM focus or opens the keyboard. Activating a field requests DOM focus and lets the native editor open the keyboard. A logical control uses the current semantic snapshot, generation and mount revision on every action. A detached or disabled target cannot be activated through a retained object.

## Physical screen-reader review

```sh
node tests/accessibility/build-device.mjs --platform ios --sha "$(git rev-parse HEAD)" --out "$RESULTS/access-phone"
node tests/accessibility/build-device.mjs --platform android --sha "$(git rev-parse HEAD)" --out "$RESULTS/access-handset"
```

These commands build arm64 artifacts under dev.domport.accessibilityprobe. They do not sign the iPhone app, install apps, enable assistive services, change device settings or grant a hardware pass.

The authorized device reviewer should provision the iPhone app and use the approved isolated installation path on each pinned device. Use a test device configured for VoiceOver or TalkBack. Start without automation flags. Record the device model, OS build, app SHA, fixture digest, screen-reader version and spoken results. The test app records only the controls of this fixture. Enter only the designated synthetic name.

1. Traverse from **Reader list** to **Your name**. Verify the field announces its name, required state and hint. Activate the field and enter Mina.
2. Navigate to **Save reader** and activate it. Verify the name changes to **Save again**, the action stays focused and the status says **Saved Mina**. Verify **Unavailable** cannot run and **Reminders** is checked.
3. Preserve the device observation independently. Export Documents/accessibility.json on iOS or files/accessibility.json on Android from the isolated app. Run `node tests/accessibility/compare-device.mjs /absolute/path/to/accessibility.json` against the same checkout. A keyboard-only run or a scripted launch cannot supply the required screen-reader events. Android's touch-exploration flag alone cannot identify TalkBack. Keep the independent observation with the trace.
