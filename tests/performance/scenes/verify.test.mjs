import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runners } from '../../harness/evidence.mjs'
import { keys, schedules, warmupPlan } from './schedule.mjs'
import { analyzeCell } from './verify.mjs'

const sha = 'a'.repeat(40), digest = 'd'.repeat(64)
const viewport = { width: 411, height: 845, scale: 2.625 }
const sceneMarker = (w) => ({ text: '', background: '#0000ffff', rect: [0,0,w,48] })
const fixtures = Object.fromEntries(keys.map((key, i) => {
  const [scene, site] = key.split('/')
  return [key, { key, scene, site, view: { viewport, body: sceneMarker(300), tap: sceneMarker(300),
    after: { marker: sceneMarker(200) }, fonts: [] }, payloadSHA256: digest, waitsForAPI: false,
    apiDelayMs: 0, network: i < 6 ? 'offline' : scene === 'streaming' ? 'tail-held' : 'loopback' }]
}))
const physical = schedules({ sha, platform: 'android', stage: 'w13', physical: true }, viewport, fixtures)
const rehearsal = schedules({ sha, platform: 'android', stage: 'integration', physical: false }, viewport, fixtures)
const time = ms => String(ms * 1e6)
const span = (name,a,b) => ({ name, start: time(a), end: time(b) })
const period = () => Array(307).fill('16666667')

function captured(trial) {
  const { host } = trial
  const body = host === 'webview' ? 200 : 150
  const response = host === 'webview' ? 410 : 365
  const marker = (width, at, id) => ({ ...sceneMarker(width), samples: 3, ink: 100,
    earliestNs: time(at-1), sampleStartNs: time(at-.5), latestNs: time(at), pixelSHA256: id.repeat(64) })
  return { trial, sha, status: 'PASS', server: null, payloadSHA256: digest, cleanProfile: true,
    primed: trial.cache === 'warm-primed' ? { complete: true, body: time(50), end: time(80) } : null,
    tap: {x: 150, y: 24}, display: { quantized: true, method: 'PixelCopy.window',
      before: marker(300, body, '3'), after: marker(200, response, '1'),
      change: { before: '0'.repeat(64), after: '1'.repeat(64) } },
    environment: { viewport: [411,845], scale: viewport.scale, textScale: 1, fonts: [],
      thermal: '0', power: 'charging', webview: runners.android.physical.webview },
    clock: { entry: time(100), body: time(body), input: time(350), inputDispatch: time(351),
      response: time(response), settled: time(body+5000), settledEnd: time(body+5040), apiWait: '0',
      periods: period(), expectedPeriods: period() },
    stages: [span('entry',100,body),span('input',350,351),span('response-visible',350,response)],
    memory: { metric: 'pss', idle: { complete: true, self: 1024, children: [] },
      settled: { complete: true, self: 2048, children: host === 'webview' ? [512] : [] } },
    unavailable: [], jank: 0, lostInput: 0, counters: { presentedFrames: 4, mounts: 2 } }
}

function result(schedule, edit = () => {}) {
  const rows = schedule.trials.map(t => captured(structuredClone(t)))
  edit(rows)
  return analyzeCell(rows, schedule, fixtures[schedule.trials[0].key], null)
}

test('physical diagnostics preserve the first three host launches and never issue a performance verdict', () => {
  const full = schedules({ sha, platform: 'android', stage: 'integration', physical: true }, viewport, fixtures)
  const selected = full.map(warmupPlan)
  assert.equal(selected.length, 64)
  for (const [index, plan] of selected.entries()) {
    assert.deepEqual(plan.trials, full[index].trials.slice(0, 3))
    assert.equal(full[index].trials.length, 315)
    assert.equal(plan.samples, 0)
    assert.equal(plan.warmups, 1)
    assert(plan.trials.every(t => t.warmup && t.round === 0))
    assert.equal(new Set(plan.trials.map(t => t.host)).size, 3)
  }
  assert.throws(() => warmupPlan(rehearsal[0]))
  assert.throws(() => warmupPlan(physical[0]))
  assert.throws(() => warmupPlan({ ...full[0], trials: full[0].trials.slice(1) }))
  const report = result(selected[0])
  assert.equal(report.status, 'BLOCKED')
  assert.equal(report.warmupsOnly, true)
  assert.equal(report.recorded, 3)
  assert(!Object.hasOwn(report, 'summary'))
  assert.equal(result(selected[0], rows => { rows[1].lostInput++ }).status, 'FAIL')
})

test('a calibration mismatch fails its own trial and preserves the rest of the schedule', () => {
  const all = schedules({ sha, platform: 'android', stage: 'integration', physical: true }, viewport, fixtures)
  for (const schedule of [warmupPlan(all[0]), physical[0]]) {
    const rows = schedule.trials.map(captured)
    const seen = []
    const verdict = analyzeCell(rows, schedule, fixtures.render, null, row => {
      seen.push(row.trial.index)
      if (row.trial.index === 1) throw new Error('Measured font set changed')
    })
    assert.equal(verdict.status, 'FAIL')
    assert.deepEqual(verdict.failed, [{ index: 1, reason: 'Measured font set changed' }])
    assert.deepEqual(seen, schedule.trials.map(t => t.index))
    assert.equal(verdict.recorded, rows.length)
    assert(!Object.hasOwn(verdict, 'summary'))
  }
})

test('100 matched rounds retain quantization bounds, stage times, memory and physical counters', () => {
  for (const schedule of physical.slice(0,2)) {
    const r = result(schedule)
    assert.equal(r.status, 'PASS', JSON.stringify(r.failed.slice(0,2)))
    assert.equal(r.recorded, 315)
    assert.equal(r.summary.domport.responseNs.n, 100)
    assert.equal(r.summary.webview.deltaBytes.p50, 1536)
    assert.equal(r.summary.domport.responseLowerNs.p95, 14_000_000)
    assert.equal(r.details.native.stageNs.input.p95, 1_000_000)
    assert.equal(r.details.domport.mounts, 200)
    assert.equal(r.details.webview.presentedFrames, 400)
  }
})

test('missing trial, rerun, bad marker, stale input and unobserved dispatch fail closed', () => {
  const mutations = [
    rows => rows.pop(), rows => rows.push(rows[0]), rows => rows.reverse(),
    rows => { rows[0].status = 'FAIL' }, rows => { rows[0].trial.round++ },
    rows => { rows[0].sha = 'b'.repeat(40) }, rows => { rows[0].payloadSHA256 = sha },
    rows => { rows[0].cleanProfile = false }, rows => { rows[0].primed = {} },
    rows => { rows[0].lostInput++ }, rows => { rows[0].clock.apiWait = '1' },
    rows => { rows[0].display.after.rect[2] = 300 },
    rows => { rows[0].display.before.background = '#ff0000ff' },
    rows => { rows[0].display.change.before = rows[0].display.change.after },
    rows => { rows[0].clock.inputDispatch = rows[0].clock.response },
    rows => { rows[0].stages.pop() }, rows => { rows[0].stages[1].end = '120' },
    rows => { rows[0].jank = 5 }, rows => { rows[0].tap.y = 60 },
    rows => { rows[0].clock.entry = Number(rows[0].clock.entry) },
    rows => { rows[1].memory.settled.children = [] }, rows => { rows[2].counters.mounts = 0 },
    rows => { rows[2].server = {} }, rows => { rows[0].environment.scale = 1 }
  ]
  for (const edit of mutations) assert.equal(result(rehearsal[0], edit).status, 'FAIL', String(edit))
  assert.equal(result(rehearsal[1], r => { r[0].primed = null }).status, 'FAIL')
  const failedWarmup = result(physical[0], r => { r[1].status = 'FAIL' })
  assert.equal(failedWarmup.status, 'FAIL')
  assert.equal(failedWarmup.failed.length, 1)
})

test('incomplete measurement, warmup mismatch and rehearsal have no percentile verdict', () => {
  assert.equal(result(rehearsal[0]).status, 'BLOCKED')
  for (const edit of [
    r => { r[0].environment.power = 'battery' }, r => { r[0].environment.thermal = 'unknown' },
    r => { r[0].unavailable = ['Child renderer ownership unavailable'] },
    r => { r[1].memory.settled.complete = false },
    r => { r[0].clock.settledEnd = time(6100) },
    r => { r[1].clock.periods[5] = '14200000' }
  ]) {
    const verdict = result(physical[0], edit)
    assert.equal(verdict.status, 'BLOCKED', String(edit))
    assert(verdict.blocked.length > 0)
    assert(!verdict.summary)
  }
})

test('a measured loss to WebView fails and overlapping bounds stay unresolved', () => {
  const memory = result(physical[0], rows => {
    for (const row of rows) if (row.trial.host === 'domport') row.memory.settled.self += 512
  })
  assert.equal(memory.status, 'FAIL')
  assert(memory.reasons.includes('median memory delta'))
  const interval = result(physical[0], rows => {
    for (const row of rows) if (row.trial.host === 'webview') row.display.before.earliestNs = time(100)
  })
  assert.equal(interval.status, 'BLOCKED')
  assert(interval.unresolved.some(reason => reason.includes('content p95')))
})
