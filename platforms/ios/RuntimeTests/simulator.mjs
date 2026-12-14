import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  closeSync, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync, writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { checkInstallFailure, checkUITest, productFingerprint, runUIOnce } from './ui-install.mjs'
import { runners } from '../../../tests/harness/evidence.mjs'

const root = fileURLToPath(new URL('../../../', import.meta.url))
const pin = runners.ios.simulator
export const exec = (tool, ...args) =>
  execFileSync(tool, args, { cwd: root, encoding: 'utf8', timeout: 180000, maxBuffer: 32 << 20 }).trim()
export const xc = (...args) => exec('xcrun', ...args)
export const json = (file, value) => writeFileSync(file, JSON.stringify(value, null, 2) + '\n')

function logged(log, cwd, tool, args, env = {}) {
  const fd = openSync(log, 'wx')
  try {
    writeFileSync(fd, JSON.stringify([tool, ...args]) + '\n')
    execFileSync(tool, args, {
      cwd, timeout: 15 * 60 * 1000, stdio: ['ignore', fd, fd], env: { ...process.env, ...env }
    })
  } catch (error) {
    console.error(readFileSync(log, 'utf8').slice(-2400))
    throw error
  } finally {
    closeSync(fd)
  }
}

function readSuite(bundle) {
  const probe = key => JSON.parse(xc('xcresulttool', 'get', 'test-results', key, '--path', bundle))
  const summary = probe('summary')
  const tests = probe('tests')
  json(bundle + '.summary.json', summary)
  json(bundle + '.tests.json', tests)
  return { summary, tests }
}

function inspectSuite(bundle, device, required, uiTest) {
  const { summary, tests } = readSuite(bundle)
  if (uiTest) checkUITest({ summary, tests }, device, uiTest)
  assert.equal(summary.result, 'Passed')
  assert.equal(summary.totalTestCount, summary.passedTests)
  assert.equal(summary.failedTests + summary.skippedTests + summary.expectedFailures, 0)
  assert.equal(summary.devicesAndConfigurations.length, 1)
  const actual = summary.devicesAndConfigurations[0].device
  assert.equal(actual.deviceId, device)
  assert.equal(actual.platform, 'iOS Simulator')
  assert.equal(actual.architecture, 'arm64')
  assert.equal(actual.osVersion, pin.os)
  assert.equal(actual.osBuildNumber, pin.build)
  assert.equal(actual.modelName, pin.model)
  const names = []
  function inspect(node) {
    if (node.nodeType === 'Test Case') {
      assert.equal(node.result, 'Passed')
      names.push(node.name)
    }
    node.children?.forEach(inspect)
  }
  tests.testNodes.forEach(inspect)
  assert.equal(names.length, summary.passedTests)
  for (const name of required) assert(names.includes(name + '()'), 'Missing executed test ' + name)
  return { device: actual, names }
}

// A new project and simulator per invocation keep the installed binary and
// test results independent of a previous run or the developer's simulator.
export function withSimulator(label, run) {
  process.chdir(root)
  const { values } = parseArgs({ options: Object.fromEntries(
    ['out', 'sha', 'platform', 'stage', 'head', 'base'].map(k => [k, { type: 'string' }])) })
  const { out, stage, sha, platform } = values
  assert.equal(platform, 'ios')
  assert(['integration', 'w13', 'candidate', 'main'].includes(stage))
  assert.match(sha, /^[a-f0-9]{40}$/)
  assert.equal(sha, exec('git', 'rev-parse', 'HEAD'))
  assert.equal(exec('git', 'status', '--porcelain', '--untracked-files=no'), '', 'Dirty tracked files')
  assert(isAbsolute(out))
  mkdirSync(dirname(out), { recursive: true })
  mkdirSync(out)
  const work = mkdtempSync(join(tmpdir(), 'domport-' + label + '-'))
  const project = join(work, 'stage')
  const runner = process.env.RUNNER ?? 'local-arm64'
  let device
  try {
    assert.match(runner, /^[a-zA-Z0-9._-]+$/)
    for (const source of ['platforms/ios', 'examples/ios', 'contracts/fixtures',
      'examples/web/assets/extensions', 'generated/extensions/ios']) {
      cpSync(source, join(project, source), { recursive: true, filter: file =>
        !['.build', '.swiftpm', 'xcuserdata', 'DomportCore.xcframework'].includes(basename(file)) })
    }
    const binary = join(project, 'platforms/ios/Runtime/DomportCore.xcframework')
    logged(join(out, 'core.log'), root, 'platforms/ios/Runtime/build-xcframework.sh', [binary], {
      CARGO_TARGET_DIR: process.env.CARGO_TARGET_DIR || join(work, 'target'),
      CARGO_BUILD_JOBS: '2'
    })
    assert(existsSync(join(binary, 'ios-arm64/libdomport.a')))
    assert(existsSync(join(binary, 'ios-arm64-simulator/libdomport.a')))
    device = xc('simctl', 'create', 'Domport-' + label + '-' + process.pid,
      'com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro', 'com.apple.CoreSimulator.SimRuntime.iOS-26-5')
    assert.match(device, /^[A-F0-9-]{36}$/i)
    const sim = (cmd, ...args) => xc('simctl', cmd, device, ...args)
    // A fresh hosted device can spend several minutes migrating services
    // before bootstatus completes. Keep its output even on a failed boot.
    // Use the existing bounded build-step budget, outside the measured run.
    logged(join(out, 'boot.log'), root, 'xcrun', ['simctl', 'bootstatus', device, '-b'])
    // Xcode can lose the UI runner's install placeholder when first-boot
    // migration restarts installcoordinationd. Finish migration and restart
    // this empty, private simulator once before installing any test bundle.
    // Never retry a failed install or test.
    sim('shutdown')
    logged(join(out, 'second-boot.log'), root, 'xcrun', ['simctl', 'bootstatus', device, '-b'])
    assert(!sim('listapps').includes('dev.domport.playground'))
    const xcode = exec('xcodebuild', '-version')
    console.log('iOS Simulator', device, xcode)
    const installations = []
    function test(name, required, uiTest) {
      const result = join(out, name + '.xcresult')
      const sdk = join(project, 'platforms/ios')
      const mode = uiTest ? ['-project', 'examples/ios/DomportPlayground.xcodeproj', '-scheme', 'DomportPlayground',
        'SWIFT_ACTIVE_COMPILATION_CONDITIONS=$(inherited) DOMPORT_RUNTIME',
        'DOMPORT_BUILD_SHA=' + sha, 'DOMPORT_RUNNER=' + runner, '-only-testing:DomportUITests/' + uiTest]
        : ['-scheme', 'Domport']
      const derived = join(work, uiTest ? 'ui' : 'sdk')
      const log = join(out, name + '.log')
      const flags = [
        ...mode, '-destination', 'platform=iOS Simulator,id=' + device, '-jobs', '2',
        '-parallel-testing-enabled', 'NO', '-derivedDataPath', derived
      ]
      if (uiTest) {
        logged(join(out, name + '.build.log'), project, 'xcodebuild', [...flags, 'build-for-testing'])
        runUIOnce({
          fingerprint: () => productFingerprint(join(derived, 'Build/Products')),
          execute: () => logged(log, project, 'xcodebuild',
            [...flags, '-resultBundlePath', result, 'test-without-building']),
          inspectFailure: () => checkInstallFailure(readSuite(result), device, readFileSync(log, 'utf8')),
          archive: proof => {
            const previous = join(out, name + '.install-failed')
            renameSync(log, previous + '.log')
            for (const suffix of ['', '.summary.json', '.tests.json']) {
              renameSync(result + suffix, previous + '.xcresult' + suffix)
            }
            const record = { name, device, uiTest, ...proof }
            json(previous + '.json', record)
            installations.push(record)
            console.warn('Recovered build retained for one more install attempt:', previous)
          }
        })
      } else {
        logged(log, sdk, 'xcodebuild', [...flags, '-resultBundlePath', result, 'test'])
      }
      const summary = inspectSuite(result, device, required, uiTest)
      if (uiTest) {
        assert.equal(summary.names.length, 1)
        xc('xcresulttool', 'export', 'attachments', '--path', result,
          '--output-path', join(out, name + '-attachments'))
      }
      console.log(name, summary.names.length, 'tests passed')
      return summary
    }
    const evidence = run({ out, sha, stage, platform, runner, project, sim, test, device })
    json(join(out, 'observations.json'), { sha, stage, platform, runner, xcode, ...evidence, installations })
    json(join(out, 'result.json'), { sha, status: 'PASS', evidence: 'observations.json' })
  } catch (error) {
    writeFileSync(join(out, 'failure.log'), String(error.stack ?? error))
    json(join(out, 'result.json'), { sha, status: 'FAIL', evidence: 'failure.log' })
    throw error
  } finally {
    try {
      if (device) {
        try { xc('simctl', 'shutdown', device) } finally { xc('simctl', 'delete', device) }
      }
    } finally {
      rmSync(work, { recursive: true, force: true })
    }
  }
}
