import assert from 'node:assert/strict'
import { copyFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { boot } from './boot.mjs'
import { extractFrameworks } from './artifacts.mjs'
import { digest, logged, runners, text } from '../native.mjs'

function rubyForProject() {
  const candidates = [process.env.DOMPORT_RUBY, 'ruby']
  try { candidates.push(join(text('mise', 'where', 'ruby@3.3.0'), 'bin/ruby')) } catch {}
  for (const ruby of candidates.filter(Boolean)) {
    try { if (text(ruby, '-rxcodeproj', '-e', 'print Xcodeproj::VERSION') === '1.28.1') return ruby } catch {}
  }
  throw new Error('Set DOMPORT_RUBY to a Ruby installation with xcodeproj 1.28.1')
}

// A cold device can spend longer migrating than a metadata query. Treat
// boot as build setup, preserve its transcript and never issue a second boot
// or change the state of a caller-provided simulator.
export function prepareSimulator({ device, existing, app, out, sim, run = logged }) {
  if (!existing) boot(device, join(out, 'rn-boot.log'), run)
  assert.ok(!sim('listapps').includes(app), 'Application namespace occupied')
}

export async function ios({ sha, standard, work, out, app, sourceBytes, bundle, recovery = false }) {
  const ruby = rubyForProject()
  const { frameworks, dependencies } = extractFrameworks(work)
  logged(join(out, 'core.log'), 'platforms/ios/Runtime/build-xcframework.sh',
    [join(work, 'DomportCore.xcframework')])
  logged(join(out, 'project.log'), ruby, ['examples/rn/ios/project.rb',
    work, frameworks, app, recovery ? 'recovery' : standard ? 'standard' : 'document', sha])
  const xc = (...args) => {
    try { return text('xcrun', ...args) }
    catch (error) { throw new Error(args.slice(0, 2).join(' ') + ': ' + error.message, { cause: error }) }
  }
  const existing = process.env.DOMPORT_SIMULATOR
  const device = existing ?? xc('simctl', 'create', 'Domport-RN-' + process.pid,
    'com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro', 'com.apple.CoreSimulator.SimRuntime.iOS-26-5')
  assert.match(device, /^[A-F0-9-]{36}$/i)
  const sim = (op, ...args) => xc('simctl', op, device, ...args)
  const result = join(out, 'native.xcresult')
  const build = join(work, 'build')
  let attempted = false
  try {
    prepareSimulator({ device, existing, app, out, sim })
    attempted = true
    logged(join(out, 'xcodebuild.log'), 'xcodebuild', ['-project', join(work, 'DomportRN.xcodeproj'),
      '-scheme', 'DomportRN', '-destination', 'platform=iOS Simulator,id=' + device, '-jobs', '2',
      '-parallel-testing-enabled', 'NO', '-derivedDataPath', build, '-resultBundlePath', result, 'test'])
    const summary = JSON.parse(xc('xcresulttool', 'get', 'test-results', 'summary', '--path', result))
    assert.equal(summary.result, 'Passed')
    assert.equal(summary.totalTestCount, 1)
    assert.equal(summary.passedTests, 1)
    assert.equal(summary.failedTests + summary.skippedTests + summary.expectedFailures, 0)
    const actual = summary.devicesAndConfigurations[0].device
    const pin = runners.ios.simulator
    assert.equal(actual.modelName, pin.model)
    assert.equal(actual.osBuildNumber, pin.build)
    assert.equal(actual.osVersion, pin.os)
    assert.equal(actual.platform, 'iOS Simulator')
    assert.equal(actual.architecture, 'arm64')
    assert.equal(actual.deviceId, device)
    const installed = sim('get_app_container', app, 'app')
    assert.ok(readFileSync(join(installed, 'input.json')).equals(sourceBytes))
    assert.ok(readFileSync(join(installed, 'main.jsbundle')).equals(bundle))
    copyFileSync(join(sim('get_app_container', app, 'data'), 'Documents/trace.jsonl'), join(out, 'trace.jsonl'))
    if (recovery) {
      assert.ok(readFileSync(join(installed, 'bundled.dpk')).equals(readFileSync(join(work, 'assets/bundled.dpk'))))
      const dir = sim('get_app_container', app, 'data')
      copyFileSync(join(dir, 'Documents/launches.jsonl'), join(out, 'launches.jsonl'))
    }
    const files = join(work, 'attachments')
    xc('xcresulttool', 'export', 'attachments', '--path', result, '--output-path', files)
    const inventory = JSON.parse(readFileSync(join(files, 'manifest.json')))
    for (const a of inventory.flatMap(test => test.attachments)) {
      const match = /^((?:[12]-(?:before|after|document)|closed)(?:-hierarchy)?)_.*\.(png|txt)$/
        .exec(a.suggestedHumanReadableName)
      if (!match) continue
      assert.equal(a.deviceId, device)
      assert.equal(a.isAssociatedWithFailure, false)
      copyFileSync(join(files, a.exportedFileName), join(out, match[1] + '.' + match[2]))
    }
    return { device: pin.model + ' ' + device, osBuild: pin.build, sdk: pin.os, dependencies,
      binarySha256: digest(readFileSync(join(installed, 'DomportRN.debug.dylib'))), package: app }
  } catch (error) {
    if (recovery && attempted) {
      for (const name of ['trace.jsonl', 'launches.jsonl']) {
        try {
          const data = sim('get_app_container', app, 'data')
          copyFileSync(join(data, 'Documents', name), join(out, 'failure-' + name))
        } catch {}
      }
    }
    throw error
  } finally {
    if (!existing) {
      try { sim('shutdown') } finally { sim('delete') }
    } else if (attempted) {
      const apps = sim('listapps')
      for (const id of [app, app + '.tests.xctrunner']) {
        if (apps.includes('"' + id + '"')) sim('uninstall', id)
      }
    }
  }
}
