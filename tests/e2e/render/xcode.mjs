import assert from 'node:assert/strict'
import { basename } from 'node:path'
import { checkUITest } from '../../../platforms/ios/RuntimeTests/ui-install.mjs'
import { digest } from '../../harness/evidence.mjs'

// A build-only success is not an executed UI test. Inspect each command
// and result separately and keep all four files in the render proof.
function action(data, phase) {
  const lines = data.toString().split(/\r?\n/)
  const args = JSON.parse(lines.shift())
  assert(Array.isArray(args) && args.every(arg => typeof arg === 'string'))
  assert.equal(args[0], 'xcodebuild')
  const markers = lines.filter(line => /^\*\* .* (?:SUCCEEDED|FAILED) \*\*$/.test(line))
  assert.deepEqual(markers, ['** TEST ' + phase + ' SUCCEEDED **'])
  return args
}

export function xcodeProof(read, meta, cases) {
  let simulator
  return cases.flatMap(({ name, method }) => {
    const evidence = []
    const load = suffix => {
      const path = name + suffix
      const data = read(path)
      evidence.push({ path: 'native/' + path, sha256: digest(data) })
      return data
    }
    const build = action(load('.build.log'), 'BUILD')
    const execute = action(load('.log'), 'EXECUTE')
    const summary = JSON.parse(load('.xcresult.summary.json'))
    const tests = JSON.parse(load('.xcresult.tests.json'))
    const id = tests.devices[0].deviceId
    assert.match(id, /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i)
    simulator ??= id
    assert.equal(id, simulator)
    const target = 'RuntimeUITests/' + method
    checkUITest({ summary, tests }, id, target)

    assert.equal(build.at(-1), 'build-for-testing')
    assert.equal(execute.at(-1), 'test-without-building')
    assert.equal(execute.at(-3), '-resultBundlePath')
    assert.equal(basename(execute.at(-2)), name + '.xcresult')
    const common = build.slice(0, -1)
    assert.deepEqual(execute.slice(0, -3), common)
    const values = prefix => common.filter(arg => arg.startsWith(prefix))
    assert.deepEqual(values('DOMPORT_BUILD_SHA='), ['DOMPORT_BUILD_SHA=' + meta.sha])
    assert.deepEqual(values('DOMPORT_RUNNER='), ['DOMPORT_RUNNER=' + meta.runner])
    assert.deepEqual(values('-only-testing:'), ['-only-testing:DomportUITests/' + target])
    assert.deepEqual(values('-destination'), ['-destination'])
    assert.equal(common[common.indexOf('-destination') + 1], 'platform=iOS Simulator,id=' + id)
    return evidence
  })
}
