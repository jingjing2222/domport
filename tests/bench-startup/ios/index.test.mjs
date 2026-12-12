import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { cells, plan } from '../plan.mjs'
import { stageInputs } from './build.mjs'
import { checkClock, checkRows, runIOS } from './index.mjs'

const sha = 'c'.repeat(40)
const schedule = plan({ sha, platform: 'ios', stage: 'integration', physical: false })
const expected = cells(schedule)[0]
const failed = expected.map(trial => ({ status:'FAIL', reason:'interrupted acquisition', sha, trial }))

test('an unselected phone is unavailable before build, launch or a primary result', async () => {
  const root = mkdtempSync(join(tmpdir(), 'startup-preflight-'))
  const former = process.env.DOMPORT_PHYSICAL_RUN
  delete process.env.DOMPORT_PHYSICAL_RUN
  try {
    const request = { sha, platform: 'ios', stage: 'w13', physical: true }
    writeFileSync(join(root, 'plan.json'), JSON.stringify(plan(request)))
    await assert.rejects(runIOS({ ...request, out: join(root, 'out'), assets: root,
      onBatch: async () => assert.fail('No phone was selected') }), { code: 'DOMPORT_UNAVAILABLE' })
  } finally {
    if (former !== undefined) process.env.DOMPORT_PHYSICAL_RUN = former
    rmSync(root, { recursive: true, force: true })
  }
})

test('a callback on the wrong epoch or a dispatch-only input clock is rejected', () => {
  const row = {
    timebase: { startNs: '3000000000', endNs: '3000010000', displayNs: '2991000000',
      mediaNs: '3000001000', uptimeNs: '3000002000' },
    clock: { entry: '2990000000', body: '3010000000', input: '3120000000',
      inputDispatch: '3130000000', response: '3150000000' },
    contacts: [
      { phase: 0, hardwareNs: '3050000000', time: '3060000000' },
      { phase: 3, hardwareNs: '3120000000', time: '3130000000' }
    ]
  }
  checkClock(row)
  for (const key of ['displayNs', 'mediaNs', 'uptimeNs']) {
    assert.throws(() => checkClock({ ...row, timebase: { ...row.timebase, [key]: '1' } }))
  }
  assert.throws(() => checkClock({ ...row, clock: { ...row.clock, input: row.clock.inputDispatch } }))
})

test('the iOS collector preserves failed records and requires exact plan order', () => {
  checkRows(failed, expected, sha)
  checkRows(failed.slice(0, 1), expected, sha, true)
  assert.throws(() => checkRows(failed.slice(0, 1), expected, sha))
  assert.throws(() => checkRows(failed.toReversed(), expected, sha))
  assert.throws(() => checkRows(failed, expected, '0'.repeat(40)))
  assert.throws(() => checkRows([{ ...failed[0], reason: '' }], expected, sha, true))
  assert.throws(() => checkRows([], expected, sha, true))
})

test('a partial or substituted presentation cannot be considered a completed sample', () => {
  const sample = { ...failed[0], status: 'PASS', display: { method: 'mount', quantized: true } }
  const capture = () => checkRows([sample], expected, sha, true)
  assert.throws(capture)
  sample.display.method = 'XCUIApplication.screenshot'
  sample.clock = { entry: '10', body: '20', input: '30', response: '40', settled: '5000000020',
    periods: Array(5).fill('16666666') }
  sample.display.before = { width: 240, height: 48, color: '#0066ff', edge: ['#0066ff', '#ffffff'],
    bottom: ['#0066ff', '#ffffff'], samples: 1, earliestNs: '9', sampleStartNs: '14', latestNs: '20' }
  assert.throws(capture, {code:'ERR_ASSERTION'})
  sample.display.before.earliestNs = '10'
  sample.display.before.edge[1] = '#0066ff'
  assert.throws(capture, {code:'ERR_ASSERTION'})
  sample.display.before.edge[1] = '#ffffff'
  sample.clock.settled = '5000000019'
  assert.throws(capture, {code:'ERR_ASSERTION'})
})

test('both benchmark drivers stage exact isolated inputs and reject links or path escapes', t => {
  const root = mkdtempSync(join(tmpdir(), 'ios-bench-stage-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const assets = join(root, 'assets')
  const staged = join(root, 'target')
  mkdirSync(join(assets, 'local'), { recursive: true })
  writeFileSync(join(assets, 'plan.json'), '{}')
  writeFileSync(join(assets, 'local/scene.html'), '<p>안녕하세요</p>')
  stageInputs(assets, staged, ['plan.json', 'local/scene.html'])
  for (const file of ['plan.json', 'local/scene.html']) {
    assert.deepEqual(readFileSync(join(staged, file)), readFileSync(join(assets, file)))
  }
  symlinkSync(join(assets, 'plan.json'), join(assets, 'link'))
  for (const source of [['../outside'], ['/external'], ['link'], ['plan.json', 'plan.json'], []]) {
    assert.throws(() => stageInputs(assets, staged, source))
  }
})
