import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { pendingMatrix, tasks } from '../../../scripts/ci/lanes.mjs'
import { matrix } from '../../harness/evidence.mjs'
import { Recorder } from '../../harness/log.mjs'
import { assemble } from './matrix.mjs'
import { partial, worst } from './partial.mjs'
import { verifyExecution } from './review.mjs'
import { direct, hardware, mobileSuites, steps } from './schedule.mjs'

const key = { platform: 'android', stage: 'candidate', sha: '1'.repeat(40), gate: true,
  tree: '2'.repeat(40), head: '3'.repeat(40), base: '4'.repeat(40) }
function temporary(t) {
  const dir = mkdtempSync(join(tmpdir(), 'domport-partial-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('the two full schedules cover every underlying work order once and use the public website entry', () => {
  const seen = new Set()
  for (const platform of matrix.platforms) {
    const both = direct(platform).map(task => task.id)
    const all = [...both, ...mobileSuites, 'O06']
    assert.equal(all.length, new Set(all).size)
    assert(both.includes('W05') && both.includes('W06') && both.includes('S01'))
    assert.equal(both.includes('P04'), platform === 'ios')
    assert.equal(both.includes('P05'), platform === 'android')
    for (const id of all) seen.add(id)
    const schedule = steps(platform)
    assert.deepEqual(schedule.slice(-7), ['remote', 'wpt', 'test262', ...hardware])
    assert(!schedule.includes('S08'))
    assert(!schedule.includes('W13'))
    assert.equal(schedule.filter(id => id === 'arm64').length, 1)
    assert(schedule.indexOf('arm64') > schedule.indexOf('mobile-link'))
  }
  assert.deepEqual([...seen].sort(), tasks.filter(t => t.scope !== 'full').map(t => t.id).sort())
  assert.equal(seen.size, 42)
})

test('a blocked run retains all 13 checks, six cases and 12 modes but cannot authorize acceptance', async t => {
  const out = join(temporary(t), 'run')
  const run = new Recorder({ ...key, out, mode: 'test' })
  run.unavailable('P14', 'No device', 'BLOCKED', true)
  run.unavailable('P15', 'No device', 'BLOCKED', true)
  assert.equal(run.finish(), 2)
  const report = await assemble({ out, summary: run.summary })
  assert.equal(report.checks.render.status, 'BLOCKED')
  assert.equal(report.checks.conformance.status, 'BLOCKED')
  assert.equal(report.checks.wordpress.status, 'NOT RUN')
  assert.equal(Object.keys(report.checks).length, 13)
  assert.equal(partial(out, report, key), 'BLOCKED')
  assert.throws(() => verifyExecution(out, { ...run.summary, mode: 'matrix', status: 'PASS',
    unexecuted: [] }, key))
  for (const change of [
    r => delete r.checks.performance,
    r => delete r.checks.wordpress.cases['classic-root'].modes.live,
    r => r.checks.wordpress.cases['block-blog'].modes.replay.sha = key.base,
    r => r.checks.startup.status = 'SKIP',
    r => r.checks.startup.evidence = '../missing',
    r => r.checks.build.status = 'PASS',
    r => r.checks.wordpress.status = 'PASS',
    r => r.head = key.sha,
    r => r.base = key.head
  ]) {
    const modified = structuredClone(report)
    change(modified)
    assert.throws(() => partial(out, modified, key))
  }
})

test('a website failure cannot be hidden by a blocked case or an incomplete summary', t => {
  const out = temporary(t)
  writeFileSync(join(out, 'events.jsonl'), '{}\n')
  const report = pendingMatrix(key, 'BLOCKED', 'No device')
  const website = report.checks.wordpress
  const record = website.cases['classic-root']
  record.modes.replay.status = 'FAIL'
  assert.throws(() => partial(out, report, key))
  record.status = 'FAIL'
  assert.throws(() => partial(out, report, key))
  website.status = 'FAIL'
  assert.equal(partial(out, report, key), 'FAIL')
})

test('status-only success, invalid omissions and lost website receipts fail closed', t => {
  const out = temporary(t)
  writeFileSync(join(out, 'events.jsonl'), '{}\n')
  assert.throws(() => partial(out, pendingMatrix(key, 'PASS', 'claimed'), key))
  assert.throws(() => worst([]))
  assert.throws(() => worst([{ status: 'UNEXECUTED' }]))
  assert.equal(worst([{ status: 'BLOCKED' }, { status: 'FAIL' }, { status: 'PASS' }]), 'FAIL')
  const report = pendingMatrix(key, 'NOT RUN', 'Incomplete')
  report.checks.wordpress.cases['classic-blog'].modes.live.evidence = 'missing.json'
  assert.throws(() => partial(out, report, key))
})

test('a rejected individual task defeats all dependent checks without hiding its own log', async t => {
  const out = join(temporary(t), 'run')
  const run = new Recorder({ ...key, out, mode: 'test' })
  await run.step('P14', 'android', () => { throw new Error('Intentional negative control') })
  assert.equal(run.finish(), 1)
  const report = await assemble({ out, summary: run.summary })
  assert.equal(report.checks.render.evidence, 'P14.log')
  for (const name of ['render', 'hostTools', 'build', 'conformance'])
    assert.equal(report.checks[name].status, 'FAIL')
  assert.equal(report.checks.startup.status, 'NOT RUN')
  assert.equal(partial(out, report, key), 'FAIL')
})
