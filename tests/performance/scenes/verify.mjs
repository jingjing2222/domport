import assert from 'node:assert/strict'
import { isDeepStrictEqual } from 'node:util'
import { comparison, frameStats, nearestRank } from '../../bench-startup/verify.mjs'
import { hosts, protocol } from '../../bench-startup/plan.mjs'
import { runners } from '../../harness/evidence.mjs'
import { verifyWebTrial } from '../web/verify.mjs'
import { verifyInventory } from './scope.mjs'

const hash = /^[0-9a-f]{64}$/
const sum = values => values.reduce((a, b) => a + b, 0)
const count = n => Number.isSafeInteger(n) && n >= 0
const positive = n => count(n) && n > 0
const available = s => typeof s === 'string' && s.length > 0 && !/unknown|unavailable/i.test(s)
function ns(value) {
  assert.equal(typeof value, 'string', 'A timestamp must be a decimal string')
  assert.match(value, /^(0|[1-9]\d{0,19})$/)
  return BigInt(value)
}
function delta(end, start) {
  const duration = Number(end - start)
  assert(count(duration), 'Time reversed or excessive interval')
  return duration
}

function marker(actual, expected, scale, start, end) {
  assert(positive(actual.samples) && positive(actual.ink))
  assert.match(actual.pixelSHA256, hash)
  assert.equal(actual.text, expected.text)
  assert.equal(actual.background, expected.background)
  if (expected.text) assert.equal(actual.color, expected.color)
  assert.equal(actual.rect.length, 4)
  assert(actual.rect.every(Number.isFinite) && actual.rect[2] > 0 && actual.rect[3] > 0)
  for (const [i, value] of actual.rect.entries()) {
    assert(Math.abs(value - expected.rect[i]) * scale <= 1.5,
      'Marker outside the reference pixel edges at dimension ' + i)
  }
  const early = ns(actual.earliestNs), sample = ns(actual.sampleStartNs)
  assert(start <= early && early <= sample && sample < end)
  assert.equal(ns(actual.latestNs), end)
  return { lo: delta(early, start), hi: delta(end, start) }
}

function timings(row, scene, schedule, missing) {
  const { clock, display, tap, stages } = row
  const [entry, body, input, dispatch, response, settled, end] = [
    'entry', 'body', 'input', 'inputDispatch', 'response', 'settled', 'settledEnd'
  ].map(name => ns(clock[name]))
  assert(entry < body && body < input && input <= dispatch && dispatch < response &&
    response < settled && settled <= end, 'Presentation or input is out of sequence')
  assert(dispatch - input < 2_000_000_000n, 'Incompatible event and dispatch clocks')
  if (settled - body < 5_000_000_000n || end - body > 5_500_000_000n) {
    missing.push('Memory measurement outside the five-second window')
  }
  assert.equal(display.quantized, true)
  assert.equal(display.method, schedule.platform === 'ios' ? 'XCUIApplication.screenshot' : 'PixelCopy.window')
  assert.match(display.change.before, hash)
  assert.equal(display.change.after, display.after.pixelSHA256)
  assert.notEqual(display.change.before, display.change.after, 'No visible response')
  const { scale } = schedule.viewport
  const content = marker(display.before, scene.view.body, scale, entry, body)
  const latency = marker(display.after, scene.view.after.marker, scale, input, response)
  const [x, y, width, height] = scene.view.tap.rect
  assert(Number.isFinite(tap.x) && Number.isFinite(tap.y))
  assert(tap.x >= x && tap.x < x + width && tap.y >= y && tap.y < y + height)
  assert(Math.abs(tap.x - x - width / 2) * scale <= 1.5 &&
    Math.abs(tap.y - y - height / 2) * scale <= 1.5, 'Unexpected tap location')
  assert.equal(ns(clock.apiWait), 0n, 'These fixtures never gate their first paint on an API')
  assert.equal(row.lostInput, protocol.pass.lostInput)
  assert(Array.isArray(stages))
  const spans = Object.create(null)
  for (const stage of stages) {
    const a = ns(stage.start), b = ns(stage.end)
    assert(available(stage.name) && a >= entry && b >= a && b <= end)
    spans[stage.name] = (spans[stage.name] ?? 0) + delta(b, a)
  }
  for (const name of ['entry', 'input', 'response-visible']) {
    const records = stages.filter(stage => stage.name === name)
    assert.equal(records.length, 1, 'Missing or duplicate ' + name + ' boundary')
    const a = ns(records[0].start), b = ns(records[0].end)
    if (name === 'entry') assert(a === entry && b <= body)
    if (name === 'input') assert(a === input && b === dispatch)
    if (name === 'response-visible') assert(a >= input && a < response && b === response)
  }
  return { content, latency, dispatchNs: delta(dispatch, input), apiWait: 0,
    settledNs: delta(end, body), spans }
}

function checkMotion(row, trial, platform) {
  if (trial.scene !== 'scroll-200ms') {
    assert(row.scroll == null)
    return
  }
  const { scroll } = row
  const start = ns(scroll.start), end = ns(scroll.end)
  assert(start > ns(row.clock.response) && end - start >= 200_000_000n)
  assert(end < ns(row.clock.settled))
  assert(ns(scroll.touchNs) > ns(row.clock.response) && ns(scroll.touchNs) <= start + 5_000_000n)
  assert(Number.isFinite(scroll.offsetBefore) && Number.isFinite(scroll.offsetAfter))
  assert(scroll.offsetAfter > scroll.offsetBefore && scroll.offsetBefore >= 0)
  assert.equal(scroll.frames, scroll.samples.length)
  assert(positive(scroll.frames) && scroll.frames >= 2)
  const receipt = scroll.receipt
  if (trial.host === 'domport') {
    assert.equal(receipt.source, 'dp_pointer')
    assert.equal(end - start, ns(receipt.durationNs))
  } else if (trial.host === 'webview') {
    assert.equal(receipt.source, 'performance.now')
    assert(receipt.turn.blockedMs >= 200 && receipt.turn.end > receipt.turn.start)
    const lower = ns(receipt.mappingStart), upper = ns(receipt.mappingEnd)
    assert(lower <= upper && receipt.sampleMs >= receipt.turn.end)
    for (const [name, stamp] of [['start', start], ['end', end]]) {
      const interval = (receipt.sampleMs - receipt.turn[name]) * 1e6
      assert(Number.isFinite(interval) && interval >= 0)
      assert.equal((lower + upper) / 2n - BigInt(Math.trunc(interval)), stamp)
    }
  } else {
    assert.equal(receipt.source, 'native-contact')
    assert.equal(receipt.blocked, false)
    assert.equal(end - start, 200_000_000n)
  }
  let previous = start - 1n
  const samples = new Set()
  for (const point of scroll.samples) {
    const at = ns(point.time)
    assert(at > previous && at <= end)
    previous = at
    if (platform === 'android') {
      assert(ns(point.sampleStartNs) >= start && ns(point.sampleStartNs) < at)
      assert.match(point.pixelSHA256, hash)
      samples.add(point.pixelSHA256)
    } else {
      assert(Number.isFinite(point.offset))
      samples.add(point.offset)
    }
  }
  assert(samples.size > 1, 'No visible movement during the blocked JS turn')
}

function environment(row, scene, schedule, missing) {
  const { viewport, platform, physical } = schedule
  const e = row.environment
  assert.deepEqual(e.viewport, [viewport.width, viewport.height])
  assert.equal(e.scale, viewport.scale)
  assert(Number.isFinite(e.textScale) && e.textScale > 0)
  const fields = ['viewport', 'scale', 'textScale', 'fonts', 'thermal', 'power', 'webview']
  if (platform === 'ios') fields.push('webKitExecutable', 'contentSize')
  for (const name of fields.slice(4)) if (!available(e[name])) missing.push('Unobserved ' + name)
  if (platform === 'android' && physical) assert.equal(e.webview, runners.android.physical.webview)
  assert.deepEqual(e.fonts, [...new Set(e.fonts)].sort())
  for (const id of e.fonts) assert.match(id, hash)
  if (scene.view.systemFontDigestsRequired && !e.fonts.length) missing.push('No observed glyph font')
  for (const id of new Set(scene.view.fonts.map(face => face.sha256))) {
    const decoded = e.faces.find(face => face.sourceSHA256 === id)
    if (!decoded || !e.fonts.includes(id)) missing.push('Unmatched web font ' + id)
    else assert.match(decoded.decodedSHA256, hash)
  }
  return Object.fromEntries(fields.map(key => [key, e[key] ?? null]))
}

function footprint(sample) {
  assert(positive(sample.self))
  assert(Array.isArray(sample.children) && sample.children.every(positive))
  const total = sum([sample.self, ...sample.children])
  assert(positive(total))
  return total
}

export function observe(row, trial, schedule, scene, identity) {
  assert.deepEqual(row.trial, trial)
  assert.equal(row.sha, schedule.sha)
  assert.equal(row.status, 'PASS', String(row.reason ?? 'Trial did not finish'))
  assert.equal(row.payloadSHA256, trial.payloadSHA256)
  assert.equal(row.cleanProfile, true, 'A preceding profile leaked into a trial')
  if (trial.cache === 'warm-primed') {
    assert.equal(row.primed.complete, true)
    assert(ns(row.primed.body) < ns(row.primed.end) && ns(row.primed.end) < ns(row.clock.entry))
  } else assert.equal(row.primed, null)
  let network = 0
  if (trial.source === 'web') {
    assert.match(identity.caSHA256, hash)
    assert.match(identity.leafSHA256, hash)
    network = verifyWebTrial(scene, trial, row.server, identity).requests
    if (trial.host !== 'webview') {
      verifyInventory(row.display.before.scope, scene.view.first ?? scene.view.before)
      verifyInventory(row.display.after.scope, scene.view.after)
    }
  } else {
    assert.equal(row.server, null)
    assert.equal(identity, null)
  }
  assert(Array.isArray(row.unavailable) &&
    row.unavailable.every(reason => typeof reason === 'string' && reason.length > 0))
  const missing = [...row.unavailable]
  const profile = environment(row, scene, schedule, missing)
  const times = timings(row, scene, schedule, missing)
  const frames = frameStats(row.clock, row.jank)
  if (frames.stratum !== trial.hz) missing.push('Unmatched or variable display rate')
  checkMotion(row, trial, schedule.platform)
  const { memory, counters } = row
  assert(positive(counters.presentedFrames), 'No OS presentation observations')
  if (trial.host === 'domport') assert(positive(counters.mounts), 'Missing native mount observations')
  assert.equal(memory.metric, schedule.platform === 'ios' ? 'phys_footprint' : 'pss')
  let settled, growth
  if (memory.idle.complete !== true || memory.settled.complete !== true) {
    missing.push('Incomplete app and child memory')
  } else {
    if (trial.host === 'webview') assert(memory.settled.children.length > 0)
    settled = footprint(memory.settled)
    growth = settled - footprint(memory.idle)
  }
  return { ...times, ...frames, network, profile, missing, settled, memory: growth,
    presented: counters.presentedFrames, mounts: counters.mounts, lostInput: row.lostInput }
}

function diagnostics(rounds) {
  return Object.fromEntries(hosts.map(host => {
    const values = rounds.map(round => round[host])
    const stages = [...new Set(values.flatMap(v => Object.keys(v.spans)))].sort()
    const stageNs = {}
    for (const stage of stages) {
      const durations = values.map(v => v.spans[stage]).filter(count)
      stageNs[stage] = { observed: durations.length, p50: nearestRank(durations, .5),
        p95: nearestRank(durations, .95) }
    }
    return [host, { stageNs, presentedFrames: sum(values.map(v => v.presented)),
      mounts: values.every(v => count(v.mounts)) ? sum(values.map(v => v.mounts)) : null,
      lostInput: sum(values.map(v => v.lostInput)) }]
  }))
}

// Reconstruct the cell from the pinned schedule outside this function. Retain
// every reason, including failures in warmups. An incomplete comparison has no
// percentile verdict, even if most observations were usable.
export function analyzeCell(rows, schedule, scene, identity, checkCalibration) {
  const { sha, platform, cell, physical, trials, warmups, samples } = schedule
  const { key, hz, cache, network } = trials[0]
  const failed = [], blocked = [], variable = [], rounds = []
  let profile = null
  if (rows.length !== trials.length) failed.push('Expected ' + trials.length + ' rows, received ' + rows.length)
  for (const [i, trial] of trials.entries()) {
    const { index } = trial
    try {
      checkCalibration?.(rows[i])
      const value = observe(rows[i], trial, schedule, scene, identity)
      if (value.stratum !== hz) variable.push({ index, stratum: value.stratum })
      if (value.missing.length) blocked.push({ index, missing: value.missing })
      if (!profile) profile = value.profile
      if (!isDeepStrictEqual(profile, value.profile)) blocked.push({ index, missing: ['Unmatched host controls'] })
      if (!trial.warmup) {
        const round = rounds[trial.round - warmups] ??= {}
        assert(!Object.hasOwn(round, trial.host))
        round[trial.host] = value
      }
    } catch (error) {
      failed.push({ index, reason: String(error.message).slice(0, 240) })
    }
  }
  const basis = { sha, platform, cell, key, hz, cache, network, profile, variable, physical,
    expected: trials.length, recorded: rows.length, warmups, samples, failed, blocked }
  if (failed.length) return { ...basis, status: 'FAIL' }
  assert.equal(rounds.length, samples)
  if (schedule.warmupsOnly === true) {
    assert(physical && schedule.stage === 'integration' && samples === 0 && warmups === 1)
    assert(trials.length === 3 && trials.every(t => t.warmup && t.round === 0))
    return { ...basis, status: 'BLOCKED', warmupsOnly: true, reason: 'No measured rounds' }
  }
  const details = diagnostics(rounds)
  if (blocked.length || !physical) return { ...basis, status: 'BLOCKED', details,
    ...(physical ? {} : { rehearsal: true, reason: 'Requires a complete physical series' }) }
  return { ...basis, ...comparison(rounds), details }
}
