import { logged } from '../native.mjs'

// Keep the caller's transcript separate when the activation probe and
// React Native host both need an isolated simulator in one evidence tree.
export function boot(device, log, run = logged) {
  run(log, 'xcrun', ['simctl', 'bootstatus', device, '-b'])
}
