import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Blocked } from './log.mjs'
import { runners } from './evidence.mjs'

function probe(...argv) {
  try {
    return execFileSync(argv[0], argv.slice(1), { timeout: 20_000, encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  } catch { return '' }
}

// On a cold hosted machine the first simctl invocation starts CoreSimulator.
// Only retry discovery. A successful query must still return one available
// runtime with both the pinned OS and build on the same record.
export function hasPinnedSimulator(read = () => probe('xcrun', 'simctl', 'list', 'runtimes', '--json')) {
  const pin = runners.ios.simulator
  for (let attempt = 0; attempt < 2; attempt++) {
    const { runtimes } = JSON.parse(read() || '{}')
    if (runtimes?.some(r => r.isAvailable === true &&
      r.version === pin.os && r.buildversion === pin.build)) return true
  }
  return false
}

export function inspect(platform) {
  if (platform === 'ios') {
    const sdk = probe('xcrun', '--sdk', 'iphoneos', '--show-sdk-version')
    const xcode = probe('xcodebuild', '-version').split('\n')[0]
    if (!sdk || !xcode) throw new Blocked('Xcode or iOS SDK unavailable')
    const configured = hasPinnedSimulator()
    const devices = JSON.parse(probe('xcrun', 'xcdevice', 'list', '--timeout', '2') || '[]')
    const physical = devices.some(d => !d.simulator && d.available &&
      d.platform === 'com.apple.platform.iphoneos' && d.modelName === runners.ios.physical.model &&
      d.operatingSystemVersion?.includes(runners.ios.physical.build))
    return { platform, xcode, sdk, pinnedSimulator: configured, pinnedPhysicalDevice: physical }
  }
  const root = process.env.ANDROID_HOME ?? process.env.ANDROID_SDK_ROOT
  const pin = runners.android
  if (!root) throw new Blocked('Missing Android SDK root')
  const parts = ['platforms/android-' + pin.compileSdk + '/android.jar',
    'build-tools/' + pin.buildTools + '/aapt2', 'ndk/' + pin.ndk + '/source.properties',
    'platform-tools/adb']
  for (const path of parts) {
    if (!existsSync(join(root, path))) throw new Blocked('Missing Android tool ' + path)
  }
  const java = probe('javac', '-version')
  if (!/^javac 17\./.test(java)) throw new Blocked('Android SDK requires JDK 17')
  const serial = process.env.ANDROID_SERIAL
  const emulator = /^emulator-\d+$/.test(serial ?? '')
  const adb = (...args) => probe(join(root, 'platform-tools/adb'), ...args)
  const fingerprint = emulator ? adb('-s', serial, 'shell', 'getprop', 'ro.build.fingerprint') : ''
  const attached = adb('devices').split('\n').filter(t => t.endsWith('\tdevice'))
  const pinnedPhysicalDevice = attached.some(line => {
    const id = line.split('\t')[0]
    if (id.startsWith('emulator-')) return false
    return adb('-s', id, 'shell', 'getprop', 'ro.build.fingerprint') === pin.physical.fingerprint
  })
  return {
    platform, java, compileSdk: pin.compileSdk, buildTools: pin.buildTools, ndk: pin.ndk,
    emulator: !!fingerprint && emulator && adb('-s', serial, 'shell', 'getprop', 'ro.kernel.qemu') === '1',
    pinnedEmulator: pin.avdImages.some(image => image.fingerprint === fingerprint),
    pinnedPhysicalDevice
  }
}

export function runtimeVersions() {
  const { runtime } = JSON.parse(readFileSync(new URL('../../contracts/matrix/sites.json', import.meta.url)))
  const versions = { node: process.versions.node, pnpm: probe('pnpm', '--version'),
    rust: probe('rustc', '--version').split(' ')[1] }
  for (const [name, version] of Object.entries(versions)) {
    if (runtime[name] !== version) throw new Blocked(name + ' needs ' + runtime[name] + ', got ' + version)
  }
  return versions
}
