import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { check, command, pins, withBuild } from './device.mjs'
import { collect } from './collect.mjs'

export async function ios(server, out, suite) {
  const serial = process.env.DOMPORT_SIMULATOR
  assert.match(serial, /^[0-9a-f-]{36}$/i, 'Select a dedicated booted simulator')
  const sim = (...args) => command('xcrun', ['simctl', ...args])
  const runtime = await sim('getenv', serial, 'SIMULATOR_ROOT')
  assert.ok(runtime.startsWith('/'))
  const plist = (file, field) => command('/usr/libexec/PlistBuddy',
    ['-c', 'Print:' + field, join(runtime, 'System/Library', file + '.plist')])
  const build = await plist('CoreServices/SystemVersion', 'ProductBuildVersion')
  const engine = await plist('Frameworks/WebKit.framework/Info', 'CFBundleVersion')
  assert.equal(build, pins.ios.simulator.build)
  assert.equal(engine, pins.ios.simulator.webkit)
  const sdk = await command('xcrun', ['--sdk', 'iphonesimulator','--show-sdk-path'])
  return withBuild(async ({ dir, packageId }) => {
    const app = join(dir, 'OrderProbe.app')
    mkdirSync(app)
    const info = { CFBundleIdentifier: packageId, CFBundleExecutable: 'OrderProbe',
      CFBundleName: 'OrderProbe', CFBundlePackageType: 'APPL', CFBundleVersion: '1',
      CFBundleShortVersionString: '1.0', MinimumOSVersion: '16.0', UILaunchScreen: {},
      NSAppTransportSecurity: { NSAllowsLocalNetworking: true }, UIDeviceFamily: [1, 2] }
    writeFileSync(join(app, 'Info.plist'), JSON.stringify(info))
    await command('plutil', ['-convert', 'binary1', join(app, 'Info.plist')])
    await command('xcrun', ['--sdk', 'iphonesimulator', 'swiftc', '-parse-as-library',
      '-target', 'arm64-apple-ios16.0-simulator', '-sdk', sdk, 'OrderProbe.swift',
      '-framework', 'WebKit', '-framework', 'UIKit', '-o', join(app, 'OrderProbe')])
    await command('codesign', ['--force','--sign','-',app])
    await sim('install', serial, app)
    try {
      return await collect(server, {
        engine: 'WKWebView', version: { build, webkit: engine },
        async open(url) {
          check(url, server)
          await sim('launch', '--terminate-running-process', serial, packageId, url)
          return {
            async screenshot() {
              const path = join(dir, 'frame.png')
              await sim('io', serial, 'screenshot', '--type=png', path)
              return readFileSync(path)
            },
            close: () => sim('terminate', serial, packageId)
          }
        }
      }, out, suite)
    } finally {
      await sim('uninstall', serial, packageId)
    }
  })
}
