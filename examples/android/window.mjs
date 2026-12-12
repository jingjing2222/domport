import { setTimeout as delay } from 'node:timers/promises'
import { performance } from 'node:perf_hooks'

// A transaction trace proves an application commit, not that the window
// manager has presented the app. Observe the actual accessibility tree, never
// replay an input, and never treat a stale prior dump as the current window.
export async function foreground(net, pkg, tmp, save, label) {
  const deadline = performance.now() + 30000
  do {
    net('shell', 'rm', '-f', tmp)
    net('shell', 'uiautomator', 'dump', tmp)
    const xml = net('exec-out', 'cat', tmp)
    if (xml.includes('package="' + pkg + '"') && xml.endsWith('</hierarchy>')) {
      save(label + '.xml', xml)
      return xml
    }
    if (xml.startsWith('<?xml')) save(label + '-pending.xml', xml)
    await delay(150)
  } while (performance.now() < deadline)
  throw new Error('App is not foreground for ' + label)
}

export function wakeEmulator(net) {
  if (net('shell', 'getprop', 'ro.kernel.qemu') !== '1') throw new Error('Expected test emulator')
  net('shell', 'input', 'keyevent', 'KEYCODE_WAKEUP')
  net('shell', 'wm', 'dismiss-keyguard')
}
