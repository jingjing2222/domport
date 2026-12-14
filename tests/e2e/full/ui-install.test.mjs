import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { invocation, verifyRecorded } from '../render/report.mjs'
import { xcodeProof } from '../render/xcode.mjs'
import { runners } from '../../harness/evidence.mjs'
import { checkInstallFailure, checkUITest, productFingerprint, runUIOnce } from '../../../platforms/ios/RuntimeTests/ui-install.mjs'

const pin = runners.ios.simulator
const deviceId = '23A35CEA-BAEB-44ED-80EF-966053C36973'
const configuration = { configurationId: '1', configurationName: 'Test Scheme Action' }
const device = { deviceId, modelName: pin.model, osVersion: pin.os,
  osBuildNumber: pin.build, architecture: 'arm64', platform: 'iOS Simulator' }
const method = 'RuntimeUITests/testStandard'
const synthetic = 'DomportUITests-Runner encountered an error'
const placeholder = '91BD83D9-FCAB-4E5F-B67D-A0023E385BB0'
const metadata = 'Failed to set metadata for dev.domport.playground.uitests.xctrunner'
const missing = 'Placeholder did not exist for UUID ' + placeholder + ' when called for ' +
  '-[IXSClientConnection _remote_IXSPlaceholder:setMetadataPromiseUUID:completion:] by client CoreSimulatorBridge'
const message = 'Failed to install or launch the test runner. (Underlying Error: Simulator device ' +
  'failed to install the application. Failed to locate promise. (Underlying Error: ' + metadata +
  '. Failed to create promise. (Underlying Error: ' + missing + ' (pid 2211). Failed to locate promise.)))'
const log = metadata + '\nDomain: IXErrorDomain\nCode: 2\nFailure Reason: Failed to create promise.\n' +
  missing + '\nDomain: IXErrorDomain\nCode: 3\nFailure Reason: Failed to locate promise.\n'

function report(ok = false) {
  const result = ok ? 'Passed' : 'Failed'
  const counts = { expectedFailures: 0, skippedTests: 0, passedTests: Number(ok), failedTests: Number(!ok) }
  const failure = { targetName: 'DomportUITests', testName: synthetic, testIdentifierString: synthetic, failureText: message }
  const summary = { ...counts, result, totalTestCount: 1, testFailures: ok ? [] : [failure],
    devicesAndConfigurations: [{ ...counts, device: { ...device }, testPlanConfiguration: { ...configuration } }] }
  const node = (nodeType, name, ...children) => ({ nodeType, name, result, children })
  const item = ok ? { ...node('Test Case', 'testStandard()'), nodeIdentifier: method + '()' } :
    { ...node('Test Case', synthetic, { nodeType: 'Failure Message', name: message }), nodeIdentifier: synthetic }
  const suite = node('Test Suite', ok ? 'RuntimeUITests' : 'System Failures', item)
  const tests = { devices: [{ ...device }], testPlanConfigurations: [{ ...configuration }],
    testNodes: [node('Test Plan', 'DomportPlayground', node('UI test bundle', 'DomportUITests', suite))] }
  return { summary, tests }
}

test('installer isolates a prelaunch installcoordinationd disconnect from test failures', () => {
  const service = 'com.apple.installcoordinationd'
  const failure = 'Couldn’t communicate with a helper application.'
  const details = 'connection to service named ' + service
  const symptom = 'Failed to install or launch the test runner. (Underlying Error: Simulator device ' +
    'failed to install the application. Failed to create promise. (Underlying Error: ' + metadata +
    '. Failed to create promise. (Underlying Error: ' + failure +
    ' Try your operation again. If that fails, quit and relaunch the application and try again. ' + details + ')))'
  const trace = log.split(missing)[0] + failure + '\nDomain: NSCocoaErrorDomain\nCode: 4097\n' +
    '    NSDebugDescription = "' + details + '";\n' +
    '    "device_identifier" = "' + deviceId + '";\n' +
    '    "operation_errorWorker" = IDELaunchiPhoneSimulatorLauncher;\n** TEST EXECUTE FAILED **\n'
  const fixture = (description = symptom) => {
    const value = report()
    value.summary.testFailures[0].failureText = description
    const suite = value.tests.testNodes[0].children[0].children[0]
    suite.children[0].children[0].name = description
    return value
  }
  const expected = { service, domain: 'NSCocoaErrorDomain', code: 4097 }
  assert.deepEqual(checkInstallFailure(fixture(), deviceId, trace), expected)
  for (const [before, after] of [[service, 'com.apple.other'], ['metadata', 'policy'],
    ['playground', 'other'], ['helper application', 'test process'], ['Try your operation again.', '']]) {
    assert.throws(() => checkInstallFailure(fixture(symptom.replace(before, after)), deviceId, trace),
      assert.AssertionError)
  }
  for (const changed of [
    trace.replace('4097', '4099'), trace.replace('NSCocoaErrorDomain', 'OtherDomain'),
    trace.replace('Code: 2', 'Code: 3'), trace.replace(service, 'com.apple.other'),
    trace.replace('helper application', 'test process'), trace.replace('playground', 'other'),
    trace.replace('IDELaunchiPhoneSimulatorLauncher', 'TestRunner'), trace.replace(deviceId, placeholder),
    trace.replace('FAILED', 'SUCCEEDED'), trace + "Test Suite 'RuntimeUITests' started.\n",
    trace + "Test Case '-[DomportUITests.RuntimeUITests testStandard]' started.\n"
  ]) assert.throws(() => checkInstallFailure(fixture(), deviceId, changed), assert.AssertionError)
  const first = { status: 65, signal: null }
  const events = []
  runUIOnce({
    fingerprint: () => 'original',
    execute() { events.push('install'); if (events.length === 1) throw first },
    inspectFailure: () => checkInstallFailure(fixture(), deviceId, trace),
    archive(record) { events.push(record) }
  })
  assert.deepEqual(events, ['install', { ...expected, sha256: 'original' }, 'install'])
})

test('installer refuses actual XCTest failures, log fragments and conflicting placeholder IDs', () => {
  assert.equal(checkInstallFailure(report(), deviceId, log), placeholder)
  for (const corrupt of [
    ({ summary }) => { summary.testFailures[0].targetName = 'DomportTests' },
    ({ summary }) => { summary.testFailures[0].testName = 'testStandard()' },
    ({ summary }) => { summary.testFailures[0].failureText = message.replace('application', 'suite') },
    ({ tests }) => { tests.testNodes[0].children[0].children[0].name = 'RuntimeUITests' },
    ({ tests }) => { tests.testNodes[0].children[0].children[0].children[0].nodeIdentifier = method + '()' },
    ({ tests }) => { tests.testNodes[0].children[0].children.push({ nodeType: 'Test Suite', name: 'RuntimeUITests' }) },
    ({ tests }) => { tests.testNodes[0].children[0].children[0].children[0].children[0].name = 'SIGABRT' }
  ]) {
    const value = report()
    corrupt(value)
    assert.throws(() => checkInstallFailure(value, deviceId, log), assert.AssertionError)
  }
  for (const trace of ['', log.replace('Code: 2', 'Code: 1'), log.replace(placeholder, deviceId),
    log.replace('Code: 3', 'Code: 4'), log.replace('playground', 'other'),
    log + "Test Case '-[DomportUITests.RuntimeUITests testStandard]' started.\n"]) {
    assert.throws(() => checkInstallFailure(report(), deviceId, trace), assert.AssertionError)
  }
  assert.throws(() => checkInstallFailure(report(true), deviceId, log), assert.AssertionError)
})

test('simulator requires exactly one matching target, configuration and method on both attempts', () => {
  checkUITest(report(true), deviceId, method)
  for (const ok of [true, false]) {
    for (const corrupt of [
      ({ summary: s }) => { s.totalTestCount = 0 },
      ({ summary: s }) => { s.passedTests++ },
      ({ summary: s }) => { s.failedTests++ },
      ({ summary: s }) => { s.skippedTests++ },
      ({ summary: s }) => { s.expectedFailures++ },
      ({ summary: s }) => { s.devicesAndConfigurations.push(s.devicesAndConfigurations[0]) },
      ({ summary: s }) => { s.devicesAndConfigurations[0].passedTests++ },
      ({ summary: s }) => { s.testFailures.push({}) },
      ({ tests }) => { tests.devices[0].deviceId = placeholder },
      ({ summary, tests }) => {
        summary.devicesAndConfigurations[0].device.deviceId = tests.devices[0].deviceId = placeholder
      },
      ({ summary, tests }) => {
        summary.devicesAndConfigurations[0].device.platform = tests.devices[0].platform = 'iOS'
      },
      ({ summary, tests }) => {
        summary.devicesAndConfigurations[0].device.osBuildNumber = tests.devices[0].osBuildNumber = 'old'
      },
      ({ tests }) => { tests.testPlanConfigurations.push(configuration) },
      ({ tests }) => { tests.testNodes.push(tests.testNodes[0]) },
      ({ tests }) => { tests.testNodes[0].children[0].name = 'DomportTests' },
      ({ tests }) => { tests.testNodes[0].children[0].children[0].result = 'Skipped' }
    ]) {
      const value = report(ok)
      corrupt(value)
      assert.throws(() => ok ? checkUITest(value, deviceId, method) :
        checkInstallFailure(value, deviceId, log), assert.AssertionError)
    }
  }
  const wrong = report(true)
  wrong.tests.testNodes[0].children[0].children[0].children[0].nodeIdentifier = 'Other/testStandard()'
  assert.throws(() => checkUITest(wrong, deviceId, method), assert.AssertionError)
  assert.throws(() => checkUITest(report(true), deviceId, 'RuntimeUITests/testMissing'), assert.AssertionError)
})

test('installer retries only once after archiving a verified prelaunch failure with unchanged binaries', () => {
  const first = { status: 65, signal: null }
  const timeline = []
  const callbacks = {
    execute() { timeline.push('run'); if (timeline.length === 1) throw first },
    fingerprint() { return 'unchanged' },
    inspectFailure() { timeline.push('inspect'); return placeholder },
    archive(proof) { assert.deepEqual(proof, { placeholder, sha256: 'unchanged' }); timeline.push('save') }
  }
  runUIOnce(callbacks)
  assert.deepEqual(timeline, ['run', 'inspect', 'save', 'run'])
  timeline.length = 0
  runUIOnce({ ...callbacks, execute() { timeline.push('run') } })
  assert.deepEqual(timeline, ['run'])
  for (const failure of [{ ...first, signal: 'SIGKILL' }, { ...first, code: 'ETIMEDOUT' }, { status: 1, signal: null }]) {
    timeline.length = 0
    assert.throws(() => runUIOnce({ ...callbacks, execute() { timeline.push('run'); throw failure } }), e => e === failure)
    assert.deepEqual(timeline, ['run'])
  }
  for (const field of ['inspectFailure', 'archive']) {
    timeline.length = 0
    assert.throws(() => runUIOnce({ ...callbacks, [field]() { throw Error(field) } }), { message: field })
    assert.equal(timeline.filter(step => step === 'run').length, 1)
  }
  timeline.length = 0
  assert.throws(() => runUIOnce({ ...callbacks, fingerprint: () => timeline.length ? 'swapped' : 'unchanged' }),
    /Build products changed during installation/)
  assert.deepEqual(timeline, ['run', 'inspect'])
  timeline.length = 0
  assert.throws(() => runUIOnce({ ...callbacks, execute() { timeline.push('run'); throw first } }), e => e === first)
  assert.deepEqual(timeline, ['run', 'inspect', 'save', 'run'])
})

test('installer fingerprint binds the test plan and both application binaries at fixed paths', t => {
  const path = mkdtempSync(join(tmpdir(), 'domport-fingerprint-'))
  t.after(() => rmSync(path, { recursive: true, force: true }))
  const files = [join(path, 'suite.xctestrun')]
  for (const name of ['DomportPlayground', 'DomportUITests-Runner']) {
    const folder = join(path, 'Debug-iphonesimulator', name + '.app')
    mkdirSync(folder, { recursive: true })
    files.push(join(folder, name))
  }
  for (const file of files) writeFileSync(file, 'A')
  const original = productFingerprint(path)
  for (const file of files) {
    writeFileSync(file, 'B')
    assert.notEqual(productFingerprint(path), original)
    rmSync(file)
    assert.throws(() => productFingerprint(path), assert.AssertionError)
    writeFileSync(file, 'A')
    assert.equal(productFingerprint(path), original)
  }
})

const renderMeta = { sha: 'a'.repeat(40), runner: 'simulator' }
const standard = { name: 'standard', method: 'testStandard' }

function renderArchive() {
  const common = ['xcodebuild', 'DOMPORT_BUILD_SHA=' + renderMeta.sha, 'DOMPORT_RUNNER=simulator',
    '-only-testing:DomportUITests/' + method, '-destination', 'platform=iOS Simulator,id=' + deviceId,
    '-derivedDataPath', '/build/ui']
  const log = (args, status) => JSON.stringify([...common, ...args]) + '\n** TEST ' + status + ' SUCCEEDED **\n'
  const { summary, tests } = report(true)
  return {
    'standard.build.log': log(['build-for-testing'], 'BUILD'),
    'standard.log': log(['-resultBundlePath', '/out/standard.xcresult', 'test-without-building'], 'EXECUTE'),
    'standard.xcresult.tests.json': JSON.stringify(tests),
    'standard.xcresult.summary.json': JSON.stringify(summary)
  }
}

function inspectRender(files, cases = [standard]) {
  return xcodeProof(path => Buffer.from(files[path]), renderMeta, cases)
}

test('render records the build, execution, summary and individual UI test', () => {
  const files = renderArchive()
  const hashes = inspectRender(files)
  assert.deepEqual(hashes.map(r => r.path).sort(), Object.keys(files).map(path => 'native/' + path).sort())
  assert.equal(new Set(hashes.map(r => r.sha256)).size, 4)
  files['standard.log'] += 'additional diagnostic\n'
  assert.notDeepEqual(inspectRender(files), hashes)
})

test('render requires exactly one successful build and one successful execution', () => {
  for (const [path, phase] of [['standard.log', 'EXECUTE'], ['standard.build.log', 'BUILD']]) {
    for (const change of [s => s.replace('SUCCEEDED', 'FAILED'), s => s.replace(phase, 'OTHER'),
      s => s.replace('** TEST', 'quoted ** TEST'), s => s + '** TEST ' + phase + ' SUCCEEDED **\n',
      s => s + '** TEST ' + phase + ' FAILED **\n', s => s.split('\n')[0]]) {
      const files = renderArchive()
      files[path] = change(files[path])
      assert.throws(() => inspectRender(files), assert.AssertionError)
    }
  }
})

test('render binds both commands to the same build, destination and method', () => {
  for (const [from, to, both] of [
    ['build-for-testing', 'build', false], ['test-without-building', 'test', false],
    ['standard.xcresult', 'variant.xcresult', false], ['-resultBundlePath', '-other', false],
    ['/build/ui', '/other/ui', false], [deviceId, placeholder, true],
    [renderMeta.sha, 'b'.repeat(40), true], ['DOMPORT_RUNNER=simulator', 'DOMPORT_RUNNER=other', true],
    ['testStandard', 'testVariant', true], ['"xcodebuild"', '"xcodebuild","-destination","unrelated"', true],
    ['"-derivedDataPath"', '"-destination","unrelated","-derivedDataPath"', true],
    ['"xcodebuild"', '"xcodebuild","-only-testing:other"', true], ['"xcodebuild"', '"other"', true]
  ]) {
    const files = renderArchive()
    for (const path of ['standard.log', 'standard.build.log']) {
      if (both || (from === 'build-for-testing') === (path === 'standard.build.log'))
        files[path] = files[path].replace(from, to)
    }
    assert.throws(() => inspectRender(files), assert.AssertionError, from)
  }
})

test('render rejects inconsistent xcresults and changes of simulator between cases', () => {
  for (const [path, from, to] of [
    ['standard.xcresult.tests.json', 'testStandard', 'testOther'],
    ['standard.xcresult.summary.json', '"failedTests":0', '"failedTests":1']
  ]) {
    const files = renderArchive()
    files[path] = files[path].replaceAll(from, to)
    assert.throws(() => inspectRender(files), assert.AssertionError)
  }
  const one = renderArchive()
  const second = Object.fromEntries(Object.entries(one).map(([path, body]) =>
    [path.replace('standard', 'variant'), body.replaceAll('standard.xcresult', 'variant.xcresult')]))
  const cases = [standard, { ...standard, name: 'variant' }]
  assert.equal(inspectRender({ ...one, ...second }, cases).length, 8)
  for (const key of Object.keys(second)) second[key] = second[key].replaceAll(deviceId, placeholder)
  assert.throws(() => inspectRender({ ...one, ...second }, cases), assert.AssertionError)
})

test('render replay reconstructs the exact command even when a run directory moves', () => {
  const sha = 'a'.repeat(40)
  const expected = { platform: 'android', stage: 'integration', sha }
  const args = ['/tools/node', 'tests/e2e/render/android.mjs', '--stage', expected.stage,
    '--platform', expected.platform, '--sha', sha, '--out', '/old/run path/native']
  const read = (command, key = expected) => invocation(Buffer.from(JSON.stringify(command) + '\nlog\n'), key)
  assert.equal(read(args), ['node', ...args.slice(1)].join(' '))
  for (const [index, value] of [[0, '/tools/other'], [1, 'tests/e2e/render/ios.mjs'],
    [3, 'candidate'], [5, 'ios'], [7, 'b'.repeat(40)], [9, 'native'], [9, '/old/run path/other']]) {
    assert.throws(() => read(args.with(index, value)), assert.AssertionError)
  }
  assert.throws(() => read([...args, '--out', args[9]]), assert.AssertionError)
  assert.throws(() => read(args.with(3, 'other'), { ...expected, stage: 'other' }), assert.AssertionError)
})

test('render replay requires every original frame, criterion and attachment after rehashing', () => {
  const report = { captures: ['standard', 'variant'].map(name => ({
    name, frames: ['first', 'updated', 'reloaded'].map(step => ({
      step, packet: { path: name + '-' + step + '.bin', sha256: 'f'.repeat(64) }
    }))
  })), rejected: ['wrong pixels'], common: [300, 200, 300] }
  const check = (actual, expected = report) => verifyRecorded('observations.json',
    Buffer.from(JSON.stringify(actual, null, 2) + '\n'), expected)
  check(structuredClone(report))
  for (const change of [
    r => r.captures.pop(), r => r.captures.reverse(), r => r.captures[1].frames.shift(),
    r => r.captures[1].frames.reverse(), r => r.captures[0].frames[1].packet.path = 'other.bin',
    r => r.captures[0].frames[1].packet.sha256 = '0'.repeat(64),
    r => r.rejected.splice(0), r => r.common[1] = 300
  ]) {
    const copy = structuredClone(report)
    change(copy)
    assert.throws(() => check(copy), assert.AssertionError)
  }
  const criterion = { assertions: 2, observations: [1, 3], variant: { observations: [4, 6] } }
  check(criterion, criterion)
  for (const change of [{ assertions: 1 }, { observations: [3, 1] }, { variant: { observations: [4] } }]) {
    assert.throws(() => check({ ...criterion, ...change }, criterion), assert.AssertionError)
  }
})
