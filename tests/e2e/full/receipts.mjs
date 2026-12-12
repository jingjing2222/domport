import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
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
