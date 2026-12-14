import assert from 'node:assert/strict'
import { join } from 'node:path'
import { artifact, matrix } from '../../harness/evidence.mjs'
import { aggregate, attach, read, ref, stepRecord } from './receipts.mjs'
import { standardResult } from './standards.mjs'
import { steps } from './schedule.mjs'

export function conformance(options) {
  const { summary, out, report, platform } = options
  const wpt = standardResult(join(out, 'wpt'), 'wpt', options)
  const test262 = standardResult(join(out, 'test262'), 'test262', options)
  for (const [id, detail] of Object.entries({ wpt, test262 })) {
    const step = summary.steps.find(row => row.id === id)
    assert.deepEqual(step.details, { result: id + '/result.json', variants: detail.selected,
      assertions: detail.assertions, rawSHA256: detail.rawSHA256, source: detail.source })
  }
  const source = ref(out, 'test262/results.jsonl')
  const observation = JSON.parse(artifact(out, source.path).toString().split('\n', 1)[0])
  const runner = read(out, 'test262/result.json')
  const subject = { source, runner: runner.runner, device: runner.device, osBuild: runner.osBuild,
    physical: runner.physical, adapter: platform === 'ios' ? 'uikit' : 'android-view',
    origin: 'https://test262.invalid', surfaceId: observation.surfaceId, generation: observation.generation }
  // All application criteria are mandatory. Count the named cases and
  // retain the per-platform verdicts and each independent website mode.
  const application = {}
  const mandatory = matrix.criteria.filter(row => row.check !== 'conformance')
  for (const check of matrix.checks.filter(name => name !== 'conformance')) {
    const cell = report.checks[check]
    assert.equal(cell.status, 'PASS', check)
    assert.equal(cell.sha, options.sha)
    const proof = ref(out, cell.evidence)
    if (cell.sha256) assert.equal(cell.sha256, proof.sha256)
    const criteria = mandatory.filter(row => row.check === check).map(row => row.id)
    assert(criteria.length)
    application[check] = { criteria, proof }
    if (check === 'wordpress') application[check].cases = cell.cases
  }
  const all = steps(platform)
  assert.equal(summary.status, 'PASS')
  assert.deepEqual(summary.unexecuted, [])
  assert.deepEqual(summary.steps.map(step => step.id), all)
  const records = all.map(id => stepRecord(out, summary, id))
  const input = attach(options, 'checks/conformance/inputs.json', {
    wpt: ref(out, 'wpt/inputs.json'), test262: ref(out, 'test262/inputs.json'),
    applications: ref(out, 'P14/native/render.js'), criteria: mandatory.map(row => row.id)
  })
  return aggregate(options, 'conformance', { subject, input,
    details: {
      'conformance.pinned-wpt': wpt,
      'conformance.pinned-test262': test262,
      'conformance.application': { assertions: mandatory.length, selected: mandatory.length,
        passed: mandatory.length, unsupported: [], exclusions: [], application, records }
    },
    dependencies: ({ id }) => id === 'conformance.pinned-wpt' ? ['wpt'] :
      id === 'conformance.pinned-test262' ? ['test262'] : all.filter(step => !['wpt', 'test262'].includes(step)) })
}
