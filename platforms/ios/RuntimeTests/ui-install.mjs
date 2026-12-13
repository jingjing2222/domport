import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readdirSync, readFileSync, readlinkSync } from 'node:fs'
import { join } from 'node:path'
import { runners } from '../../../tests/harness/evidence.mjs'

const pin = runners.ios.simulator
const target = 'DomportUITests'
const bundleId = 'dev.domport.playground.uitests.xctrunner'
const synthetic = target + '-Runner encountered an error'
const scheme = { configurationId: '1', configurationName: 'Test Scheme Action' }

function checkRun({ summary, tests }, device, status) {
  const passed = Number(status === 'Passed')
  assert.equal(summary.result, status)
  assert.equal(summary.totalTestCount, 1)
  assert.equal(summary.devicesAndConfigurations.length, 1)
  const run = summary.devicesAndConfigurations[0]
  for (const counts of [summary, run]) {
    assert.equal(counts.passedTests, passed)
    assert.equal(counts.failedTests, 1 - passed)
    assert.equal(counts.skippedTests, 0)
    assert.equal(counts.expectedFailures, 0)
  }
  assert.equal(summary.testFailures.length, 1 - passed)
  assert.equal(run.device.deviceId, device)
  assert.equal(run.device.platform, 'iOS Simulator')
  assert.equal(run.device.architecture, 'arm64')
  assert.equal(run.device.osVersion, pin.os)
  assert.equal(run.device.osBuildNumber, pin.build)
  assert.equal(run.device.modelName, pin.model)
  assert.deepEqual(tests.devices, [run.device])
  assert.deepEqual(run.testPlanConfiguration, scheme)
  assert.deepEqual(tests.testPlanConfigurations, [scheme])
  function exactlyOne(nodes, type, name) {
    assert.equal(nodes.length, 1)
    const [node] = nodes
    assert.equal(node.nodeType, type)
    assert.equal(node.name, name)
    assert.equal(node.result, status)
    return node
  }
  const plan = exactlyOne(tests.testNodes, 'Test Plan', 'DomportPlayground')
  const bundle = exactlyOne(plan.children, 'UI test bundle', target)
  return (suite, name) => exactlyOne(
    exactlyOne(bundle.children, 'Test Suite', suite).children, 'Test Case', name)
}

export function checkUITest(report, device, method) {
  const [suite, name] = method.split('/')
  const test = checkRun(report, device, 'Passed')(suite, name + '()')
  assert.equal(test.nodeIdentifier, method + '()')
}

// Xcode reports this pre-launch failure as one *synthetic* failed case.
// No real case, second configuration, crash, timeout or other launch error
// qualifies. Treat an unknown xcresult format as a hard failure.
export function checkInstallFailure(report, device, log) {
  const test = checkRun(report, device, 'Failed')('System Failures', synthetic)
  assert.equal(test.nodeIdentifier, synthetic)
  const [issue] = report.summary.testFailures
  assert.equal(issue.targetName, target)
  assert.equal(issue.testName, synthetic)
  assert.equal(issue.testIdentifierString, synthetic)
  const message = issue.failureText
  assert.deepEqual(test.children, [{ name: message, nodeType: 'Failure Message' }])
  assert(!/^Test (?:Case|Suite) '/m.test(log), 'A test already started')
  assert(log.includes('Failed to set metadata for ' + bundleId +
    '\nDomain: IXErrorDomain\nCode: 2\nFailure Reason: Failed to create promise.'))
  const service = 'com.apple.installcoordinationd'
  const reason = 'Couldn’t communicate with a helper application.'
  const detail = 'connection to service named ' + service
  const disconnect = 'Failed to install or launch the test runner. (Underlying Error: ' +
    'Simulator device failed to install the application. Failed to create promise. ' +
    '(Underlying Error: Failed to set metadata for ' + bundleId + '. Failed to create promise. ' +
    '(Underlying Error: ' + reason + ' Try your operation again. If that fails, quit and relaunch ' +
    'the application and try again. ' + detail + ')))'
  if (message === disconnect) {
    assert(log.includes(reason + '\nDomain: NSCocoaErrorDomain\nCode: 4097\n'))
    assert(log.includes('NSDebugDescription = "' + detail + '";'))
    assert(log.includes('"device_identifier" = "' + device + '";'))
    assert(log.includes('"operation_errorWorker" = IDELaunchiPhoneSimulatorLauncher;'))
    assert.deepEqual(log.match(/^\*\* TEST EXECUTE .* \*\*$/gm), ['** TEST EXECUTE FAILED **'])
    return { service, domain: 'NSCocoaErrorDomain', code: 4097 }
  }
  assert(message.startsWith('Failed to install or launch the test runner. (Underlying Error: ' +
    'Simulator device failed to install the application. Failed to locate promise. ' +
    '(Underlying Error: Failed to set metadata for ' + bundleId + '. Failed to create promise. '))
  const id = /Placeholder did not exist for UUID ([0-9A-F]{8}(?:-[0-9A-F]{4}){3}-[0-9A-F]{12}) when called for /.exec(message)
  assert(id && message.includes('setMetadataPromiseUUID:completion:] by client CoreSimulatorBridge'))
  assert(log.includes('Placeholder did not exist for UUID ' + id[1] + ' when called for '))
  assert(log.includes('Domain: IXErrorDomain\nCode: 3\nFailure Reason: Failed to locate promise.'))
  return id[1]
}

// Hash the ephemeral build products, including the xctestrun manifest and
// referenced app and runner. No recompilation between attempts.
export function productFingerprint(products) {
  const hash = createHash('sha256')
  const inputs = []
  function visit(relative) {
    for (const entry of readdirSync(join(products, relative), { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name))) {
      const path = join(relative, entry.name)
      if (entry.isDirectory()) {
        visit(path)
      } else {
        const full = join(products, path)
        const bytes = entry.isSymbolicLink() ? readlinkSync(full) : readFileSync(full)
        inputs.push(path)
        hash.update(JSON.stringify([path, entry.isSymbolicLink(), createHash('sha256').update(bytes).digest('hex')]))
      }
    }
  }
  visit('')
  assert(inputs.some(path => path.endsWith('.xctestrun')), 'Missing test manifest')
  for (const name of ['DomportPlayground', target + '-Runner']) {
    assert(inputs.includes('Debug-iphonesimulator/' + name + '.app/' + name), 'Missing ' + name)
  }
  return hash.digest('hex')
}

export function runUIOnce({ fingerprint, execute, inspectFailure, archive }) {
  const before = fingerprint()
  try {
    execute()
  } catch (error) {
    if (error.status !== 65 || error.signal !== null || error.code) throw error
    const failure = inspectFailure()
    const details = typeof failure === 'string' ? { placeholder: failure } : failure
    assert.equal(fingerprint(), before, 'Build products changed during installation')
    archive({ ...details, sha256: before })
    execute()
  }
}
