import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { keys, schedules } from './schedule.mjs'
import { localInput } from './local.mjs'

const identity = { sha: '1'.repeat(40), platform: 'ios', stage: 'candidate', physical: true }
const viewport = { width: 402, height: 796, scale: 3 }
const fixtures = Object.fromEntries(keys.map((key, i) => {
  const [scene, site] = key.split('/')
  return [key, { key, scene, site, payloadSHA256: i.toString(16).padStart(64, '0'),
    network: i < 6 ? 'offline' : i === 9 ? 'tail-held' : 'loopback',
    apiDelayMs: 0, waitsForAPI: false, view: { viewport } }]
}))

test('the shared Hangul fixture requests the system font on both device geometries', () => {
  const android = { width: 411, height: 845, scale: 2.625 }
  const html = localInput('hangul-paragraph', viewport)
  assert.deepEqual(html, localInput('hangul-paragraph', android))
  assert.match(html.toString(), /body\{font-family:system-ui\}/)
})

test('the scrolling handler checks monotonic duration across a wall-clock step', () => {
  const script = localInput('scroll-200ms', viewport).toString().match(/<script>([\s\S]*?)<\/script>/)[1]
  const run = (wall, monotonic) => {
    const clock = samples => ({ now() {
      if (typeof samples==='function') return samples()
      assert(samples.length, 'The handler kept waiting for a frozen clock')
      return samples.shift()
    } })
    const calls = {}, window = {}
    const document = { getElementById: () => ({
      style: {}, addEventListener(name, callback) { calls[name] = callback }
    }) }
    runInNewContext(script, { document, window, Date: clock(wall), performance: clock(monotonic) })
    assert.equal(calls.pointerdown, undefined)
    calls.click()
    calls.pointerdown()
    return { ...window.domportBenchScroll }
  }
  // The first wall reading crosses the deadline before the monotonic
  // interval does. Chromium can then report an earlier second wall reading.
  assert.deepEqual(run([0,202,199,200,202], [0,198.9,202.3]),
    { start: 0, end: 202.3, blockedMs: 202 })
  // The local document clock can be constant throughout one input turn.
  // The OS observer measures the full handler independently in that case.
  assert.deepEqual(run([10,200,212], [17,17]), { start: 17, end: 17, blockedMs: 202 })
  // Clock failures must be bounded and leave the short measurement visible.
  let calls=0
  assert.deepEqual(run(()=>{assert(++calls<=1_048_577);return 0},()=>0),
    { start:0, end:0, blockedMs:0 })
  assert.deepEqual(run(()=>0,[0,500,1000]), { start:0, end:1000, blockedMs:0 })
  assert.deepEqual(run([0,202,1000],[0,2,2]), { start:0, end:2, blockedMs:1000 })
})

test('fixed 64 cells retain all 20,160 trials and rotate the first host', () => {
  const cells = schedules(identity, viewport, fixtures)
  assert.equal(cells.length, 64)
  let index = 0
  for (const [cell, plan] of cells.entries()) {
    assert.equal(plan.cell, cell)
    assert.equal(plan.trials.length, 315)
    const rotation = ['native', 'webview', 'domport']
    for (const [i, trial] of plan.trials.entries()) {
      assert.equal(trial.index, index++)
      assert.equal(trial.cell, cell)
      assert.equal(trial.round, Math.floor(i / 3))
      assert.equal(trial.warmup, i < 15)
      assert.equal(trial.host, rotation[(cell + trial.round + i % 3) % 3])
      assert.equal(trial.hz, cell < 32 ? 60 : 120)
      assert.equal(trial.cache, cell % 2 ? 'warm-primed' : 'cold-reset')
      assert.equal(trial.key, keys[Math.floor(cell % 32 / 2)])
      assert.equal(trial.source, cell % 32 < 12 ? 'local' : 'web')
      assert.equal(trial.site, trial.key.split('/')[1])
    }
  }
  assert.equal(index, 20160)
  assert.deepEqual(schedules({ ...identity, platform: 'android' }, viewport, fixtures)
    .map(s => s.trials), cells.map(s => s.trials))
})

test('a rehearsal cannot shrink a mandatory stage or drop a peer', () => {
  const smoke = { ...identity, physical: false, stage: 'integration' }
  const cells = schedules(smoke, viewport, fixtures)
  assert.equal(cells.length, 32)
  assert(cells.every(s => s.warmups === 0 && s.samples === 1 && s.trials.length === 3))
  for (const stage of ['w13', 'candidate', 'main']) {
    assert.throws(() => schedules({ ...smoke, stage }, viewport, fixtures))
  }
})

test('pinned inputs reject substituted scenarios, sites, viewports, network and digests', () => {
  for (const edit of [
    s => { delete s['wordpress/block-split'] }, s => { s.extra = s.render },
    s => { s['wordpress/block-root'].site = 'classic-root' },
    s => { s.render.scene = 'render-color' }, s => { s.streaming.network = 'loopback' },
    s => { s.render.view.viewport.width++ }, s => { s.render.payloadSHA256 = 'x' },
    s => { s['react-tooltip'].waitsForAPI = true }
  ]) {
    const scenes = structuredClone(fixtures)
    edit(scenes)
    assert.throws(() => schedules(identity, viewport, scenes))
  }
})
