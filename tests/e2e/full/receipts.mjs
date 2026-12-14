import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, normalize } from 'node:path'
import { artifact, digest, matrix, validateProof } from '../../harness/evidence.mjs'
import { verifyArm64 } from './arm64.mjs'
import { checkCommands } from './commands.mjs'

export const read = (out, path) => JSON.parse(artifact(out, path))
export const ref = (out, path) => ({ path, sha256: digest(artifact(out, path)) })
export function checked(out, pointer) {
  const bytes = artifact(out, pointer.path)
  assert.equal(digest(bytes), pointer.sha256, 'Changed ' + pointer.path)
  return bytes
}

function relative(path) {
  assert.equal(typeof path, 'string')
  assert.match(path, /^[A-Za-z0-9_-][A-Za-z0-9_./-]*$/)
  assert.equal(normalize(path), path)
  assert(!path.startsWith('../'))
  return path
}

// A review computes the same bytes in memory. It cannot update a capture.
export function attach({ out, review }, path, object) {
  const bytes = Buffer.from(JSON.stringify(object) + '\n')
  const location = join(out, relative(path))
  if (!review) {
    mkdirSync(dirname(location), { recursive: true, mode: 0o700 })
    writeFileSync(location, bytes, { flag: 'wx', mode: 0o600 })
  }
  const pointer = ref(out, path)
  assert.equal(pointer.sha256, digest(bytes), 'Changed derived evidence ' + path)
  return pointer
}

export function context({ sha, stage, platform }, check) {
  return { sha, stage, platform, check }
}

export function receipt(options, check, proof) {
  validateProof(options.out, proof, context(options, check))
  const path = 'checks/' + check + '/proof.json'
  const pointer = attach(options, path, proof)
  return { sha: options.sha, status: 'PASS', evidence: path, sha256: pointer.sha256 }
}

// Validate a nested proof against its original root, then qualify its file
// references for the matrix. Neither traces nor native observations change.
export function include(options, check, directory, original) {
  const from = relative(directory)
  const root = join(options.out, from)
  const proof = read(root, 'proof.json')
  if (original) assert.deepEqual(proof, original)
  validateProof(root, proof, context(options, check))
  function qualify(value) {
    if (Array.isArray(value)) return value.map(qualify)
    if (!value || typeof value !== 'object') return value
    if (Object.hasOwn(value, 'path') && Object.hasOwn(value, 'sha256')) {
      checked(root, value)
      return { ...value, path: join(from, relative(value.path)) }
    }
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, qualify(v)]))
  }
  return receipt(options, check, { ...qualify(proof), original: ref(options.out, join(from, 'proof.json')) })
}

// A process exit and summary counts cannot identify which view acknowledged
// a scroll. Bind the raw W07 trace and replay its independent native clocks.
function scrollProof(out, { sha, stage, platform }, pointer) {
  assert.equal(pointer?.path, 'W07/observations.json')
  const report = JSON.parse(checked(out, pointer))
  assert.deepEqual([report.sha, report.stage, report.platform, report.engine, report.host, report.adapter],
    [sha, stage, platform, 'domport', 'runtime', platform === 'ios' ? 'uikit' : 'android-view'])
  assert.deepEqual([report.physical, report.physicalObservation, report.fallback, report.raw],
    [false, 'NOT RUN', false, 'scroll.json'])
  const fixture = digest(readFileSync(new URL('../../scroll/assets/fixture.js', import.meta.url)))
  assert.equal(ref(out, 'W07/fixture.js').sha256, fixture)
  const raw = ref(out, 'W07/scroll.json')
  const trace = JSON.parse(checked(out, raw))
  assert.deepEqual([trace.sha, trace.digest, report.fixtureSha256, trace.generation, trace.same, trace.phase, trace.error],
    [sha, fixture, fixture, 1, true, 'Finished', ''])
  const max = (1n << (platform === 'ios' ? 64n : 63n)) - 1n
  const ns = value => {
    assert(typeof value === 'string' && /^(?:0|[1-9]\d*)$/.test(value))
    assert(value.length <= 20)
    const time = BigInt(value)
    assert(time <= max, 'Invalid scroll timestamp')
    return time
  }
  const { events } = trace
  const ends = new Map(), processed = new Map()
  let sequence = 0
  for (const event of events) {
    const { phase, view, x, y } = event
    assert(Number.isFinite(x) && Number.isFinite(y) && event.main === true)
    if (['drag', 'momentum', 'end', 'script'].includes(phase)) assert.equal(event.sequence, ++sequence)
    if (phase !== 'end' && phase !== 'processedEnd') continue
    const rows = phase === 'end' ? ends : processed
    assert(Number.isSafeInteger(view) && view > 0 && !rows.has(event.sequence))
    rows.set(event.sequence, [view, x, y])
  }
  assert(ends.size > 0)
  assert.deepEqual(processed, ends)
  // The UI publishes a sequence before the worker can consume it. Several
  // positions can coalesce, so require a source for each observed turn,
  // without requiring a turn for every position. The callback arrives on
  // the UI thread later. Its timestamp is the start on the document thread.
  const positions = new Map()
  let prior = 0, free = 0n
  for (const event of events) {
    if (['drag', 'momentum', 'script'].includes(event.phase)) {
      assert.equal(ns(event.duration), 0n)
      positions.set(event.sequence, event)
    }
    if (event.phase !== 'processed') continue
    const origin = positions.get(event.sequence)
    assert(origin, 'Missing native position for scroll turn')
    assert.deepEqual([event.view, event.x, event.y], [origin.view, origin.x, origin.y])
    const time = ns(event.time), duration = ns(event.duration)
    assert(event.sequence > prior, 'Repeated or reordered scroll turn')
    assert(ns(origin.time) <= time, 'Scroll turn predates its input')
    assert(time >= free, 'Overlapping document turns')
    free = time + duration
    assert(free <= max, 'Scroll turn exceeds the clock range')
    prior = event.sequence
  }
  const busy = events.find(e => e.view === 2 && e.phase === 'processed' && ns(e.duration) >= 200000000n)
  assert(busy)
  // The pinned fixture starts the intentional delay only after the outer
  // view passes 170 CSS pixels under inertia, beyond the short drag.
  assert(positions.get(busy.sequence).phase === 'momentum' && busy.y > 170,
    'Long turn is unrelated to the fixture trigger')
  assert.equal(report.longTurnNs, busy.duration)
  const start = ns(busy.time), stop = start + ns(busy.duration)
  const during = e => start < ns(e.time) && ns(e.time) < stop
  const frames = trace.frames.filter(during)
  const motion = events.filter(e => e.view === 2 && e.phase === 'momentum' && during(e))
  // Frame callbacks and motion updates are separate streams.
  for (const samples of [frames, motion]) {
    assert(samples.length >= 3 && samples.every((s, i) =>
      Number.isFinite(s.y) && s.main === true && (!i || ns(samples[i - 1].time) < ns(s.time))))
  }
  // Both native probes append only on a change in the viewport offset.
  assert(frames.every((s, i) => !i || s.y !== frames[i - 1].y), 'Repeated scroll position')
  assert.equal(report.framesDuringJS, frames.length)
  assert.equal(report.nativeMomentumSamples, motion.length)
  const distance = frames.at(-1).y - frames[0].y
  assert(distance > 5)
  assert.equal(report.distanceDuringJS, distance)
  return raw
}

export function stepRecord(out, summary, id) {
  const rows = summary.steps.filter(row => row.id === id)
  assert.equal(rows.length, 1, 'Missing or duplicate execution ' + id)
  const row = rows[0]
  assert.equal(row.status, 'PASS', id)
  assert.equal(row.executed, true, id)
  assert.equal(row.exit, 0, id)
  assert(!row.details?.smoke && !row.host.startsWith('development-'))
  assert.equal(row.evidence, id + '.log')
  const log = artifact(out, row.evidence)
  assert(log.toString().startsWith('Build ' + summary.sha + ' · ' + row.host + ' · ' + id + '\n'))
  // Check harness summaries rather than source, fixture contents or names
  // of negative cases printed by a test.
  assert.doesNotMatch(log.toString(), /^(?:test result: .*\b[1-9]\d* ignored;|(?:ℹ |# )(?:skipped|todo|cancelled) [1-9]\d*\s*$)/m)
  const record = { id, host: row.host, commands: row.commands, log: ref(out, row.evidence) }
  if (summary.mode === 'matrix') record.completions = checkCommands(out, summary, row)
  if (id === 'arm64') {
    assert.equal(row.host, summary.platform)
    const proof = verifyArm64(out, summary.platform)
    assert.deepEqual(row.details, proof)
    record.probes = proof
  }
  if (row.details?.result) {
    const target = relative(row.details.result)
    assert.equal(target, id + '/result.json')
    const result = read(out, target)
    assert.equal(result.sha, summary.sha, id)
    assert.equal(result.status, 'PASS', id)
    if (result.stage !== undefined) assert.equal(result.stage, summary.stage, id)
    if (result.platform !== undefined) assert.equal(result.platform,
      row.host === 'shared' ? 'shared' : summary.platform, id)
    assert(!result.smoke && !result.mock && !result.provisional && !result.fallback)
    for (const field of ['skipped', 'failed', 'flaky', 'timedOut']) {
      if (Object.hasOwn(result, field)) assert.equal(result[field], 0, id + ' ' + field)
    }
    record.result = ref(out, target)
    record.evidence = ref(out, join(id, relative(result.evidence)))
  }
  if (id === 'W07') record.scroll = scrollProof(out, summary, record.evidence)
  return record
}

export function stageTimes(out, summary) {
  const events = artifact(out, 'events.jsonl').toString().trimEnd().split('\n').map(line => JSON.parse(line))
  assert.equal(events[0].type, 'start')
  const captured = new Map()
  let previous = 0n
  for (const event of events) {
    assert.equal(event.sha, summary.sha)
    const now = BigInt(event.monotonicNs)
    assert(now > previous, 'Out of sequence runner events')
    previous = now
    if (event.type === 'step-start') {
      assert(!captured.has(event.id), 'Duplicate start')
      captured.set(event.id, { start: event.monotonicNs })
    } else if (event.type === 'step-end') {
      const item = captured.get(event.id)
      assert(item && !item.end, 'Unpaired completion')
      item.end = event.monotonicNs
      item.status = event.status
      item.exit = event.exit
    }
  }
  for (const step of summary.steps.filter(row => row.status === 'PASS')) {
    const entry = captured.get(step.id)
    assert.equal(entry?.status, step.status, 'Missing execution record ' + step.id)
    assert.equal(entry.exit, 0)
  }
  return captured
}

// Aggregate verdicts use host-side start/completion times, never invented
// native input times. The correlated document comes from a separately
// validated runtime trace. All primary samples remain in their own clocks.
export function aggregate(options, check, config) {
  const { out, summary, times } = options
  const { input, subject, dependencies, extra = {}, details = {} } = config
  const scope = context(options, check)
  const { runner, device, osBuild, adapter, physical } = subject
  const actor = { sha: options.sha, runner, device, osBuild, adapter, engine: 'domport' }
  const rows = matrix.criteria.filter(row => row.check === check)
  assert(rows.length > 0)
  const orders = new Map(rows.map(row => [row.id, dependencies(row)]))
  const ids = [...new Set([...orders.values()].flat())]
  assert(ids.length > 0)
  const steps = summary.steps.filter(row => ids.includes(row.id)).map(row => {
    const record = stepRecord(out, summary, row.id)
    const time = times.get(row.id)
    assert(time && time.status === 'PASS' && time.exit === 0)
    return { ...record, ...time }
  })
  assert.deepEqual(steps.map(row => row.id).sort(), ids.sort())
  const save = (key, data) => attach(options, 'checks/' + check + '/' + key + '.json', data)
  const log = save('sources', { ...scope, steps, subject: subject.source })
  checked(out, input)
  checked(out, subject.source)
  const events = []
  const emit = (type, monotonicNs, data) => {
    const { origin, surfaceId, generation, elementId = null, requestId = null } = subject
    events.push({ ...actor, origin, surfaceId, generation, elementId, requestId, monotonicNs,
      type, sequence: events.length + 1, bundleSha256: input.sha256,
      data: { clock: 'runner', check, ...data } })
    return events.length
  }
  emit('execution-start', steps[0].start, { input })
  const observed = new Map(steps.map(step => [step.id,
    emit('suite-complete', step.end, { step: step.id, log: step.log, evidence: step.evidence, exit: step.exit })]))
  emit('execution-complete', steps.at(-1).end, { exit: 0, log })
  const criteria = {}
  for (const [id, required] of orders) {
    const observations = required.map(step => observed.get(step)).sort((a, b) => a - b)
    assert(observations.length && observations.every(Number.isSafeInteger), 'Missing observations ' + id)
    assert.equal(new Set(observations).size, observations.length)
    const more = details[id] ?? {}
    criteria[id] = save(id, { assertions: observations.length, ...more, id, sha: options.sha,
      status: 'PASS', observations, sources: required })
  }
  const proof = { ...actor, ...scope, physical, host: 'runtime', executed: true, exit: 0, fallback: false,
    failed: 0, skipped: 0, flaky: 0, timedOut: 0, command: summary.invocation.join(' '),
    criteria, input, log, trace: save('events', events), ...extra }
  return receipt(options, check, proof)
}
