import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Recorder } from '../../harness/log.mjs'
import { digest, matrix, runners, validateProof } from '../../harness/evidence.mjs'
import { attach, checked, include, stageTimes, stepRecord } from './receipts.mjs'

const sha = '1'.repeat(40)
function temporary(t) {
  const root = mkdtempSync(join(tmpdir(), 'domport-archive-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}
test('W07 binds each end acknowledgement and counts distinct native samples during the blocked turn', async t => {
  const out = join(temporary(t), 'capture')
  const run = new Recorder({ sha, mode: 'test', platform: 'android', stage: 'candidate', out })
  const dir = join(out, 'W07')
  mkdirSync(dir)
  const save = (name, data) => writeFileSync(join(dir, name + '.json'), JSON.stringify(data))
  const fixture = readFileSync(new URL('../../scroll/assets/fixture.js', import.meta.url))
  const fixtureSha256 = digest(fixture)
  writeFileSync(join(dir, 'fixture.js'), fixture)
  save('result', { sha, status: 'PASS', evidence: 'observations.json' })
  const report = { sha, stage: 'candidate', platform: 'android', physical: false, physicalObservation: 'NOT RUN',
    engine: 'domport', host: 'runtime', adapter: 'android-view', fallback: false, raw: 'scroll.json', fixtureSha256,
    longTurnNs: '201000000', framesDuringJS: 4, nativeMomentumSamples: 3, distanceDuringJS: 12 }
  save('observations', report)
  await run.step('W07', 'android', () => ({ result: 'W07/result.json' }))
  run.finish()
  const start = 9007199254740992n
  const stamp = n => String(start + BigInt(n))
  const sample = (phase, sequence, view, y, at, duration = '0') => ({
    phase, sequence, view, x: 0, y, main: true, time: stamp(at), duration
  })
  const trace = { sha, digest: fixtureSha256, generation: 1, phase: 'Finished', error: '', same: true,
    events: [sample('end', 1, 5, 88, -5), sample('processedEnd', 1, 5, 88, -4),
      sample('end', 2, 5, 37, -3), sample('processedEnd', 2, 5, 37, -2),
      sample('drag', 3, 80, 18, -1),
      ...[0, 2, 5, 7, 201000000].map((at, i) => sample('momentum', 4 + i, 2, 180 + i * 5, at)),
      // The consumer reports the turn after its origin and may skip
      // coalesced positions. Its timestamp still marks the worker start.
      sample('processed', 4, 2, 180, 0, report.longTurnNs),
      sample('end', 9, 2, 200, 202000000), sample('processedEnd', 9, 2, 200, 203000000)],
    frames: [1, 2, 3, 9].map((at, i) => ({ time: stamp(at), y: 178 + 4 * i, main: true })) }
  const verify = () => stepRecord(out, run.summary, 'W07')
  save('scroll', trace)
  const good = verify()
  const rejected = change => {
    const wrong = structuredClone(trace)
    change(wrong)
    save('scroll', wrong)
    assert.throws(verify, { code: 'ERR_ASSERTION' })
  }
  rejected(x => { x.events[1].view = 75 })
  rejected(x => { x.events[1].sequence = 2 })
  rejected(x => { x.events[1].sequence = 2; x.events[3].sequence = 1 })
  rejected(x => { x.events[1].x = -2 })
  rejected(x => { x.events.at(-1).y = 0 })
  rejected(x => { x.events[4].x = null })
  rejected(x => { x.events.push({ ...x.events[1] }) })
  rejected(x => { x.events.pop() })
  rejected(x => { x.events[8].time = x.events[7].time })
  rejected(x => { x.frames[2].time = x.frames[1].time })
  rejected(x => { x.frames[2].time = '0' + x.frames[2].time })
  rejected(x => { x.frames[0].time = String(start) })
  rejected(x => { x.events[8].time = stamp(201000000) })
  rejected(x => { x.events[10].sequence = 100 })
  rejected(x => { x.events[10].sequence = '4' })
  rejected(x => { x.events[10].x = 1 })
  rejected(x => { x.events[10].y = 181 })
  rejected(x => { x.events[5].view = 75 })
  rejected(x => { x.events[5].phase = 'script' })
  rejected(x => { x.events[5].duration = '1' })
  rejected(x => { x.events[5].time = stamp(1) })
  rejected(x => { x.frames[2].y = x.frames[1].y })
  rejected(x => { x.events.splice(11, 0, { ...x.events[10] }) })
  rejected(x => { x.events.splice(5, 0, x.events.splice(10, 1)[0]) })
  rejected(x => { x.events.splice(5, 0, sample('processed', 3, 80, 18, -1, '2')) })
  rejected(x => { x.events.splice(5, 0, sample('processed', 3, 80, 18, -2, '1')) })
  rejected(x => { x.events[5].time = '  ' + stamp(0) })
  rejected(x => { x.events[5].time = '18446744073709551616' })
  rejected(x => { x.events[10].y = x.events[5].y = 170 })
  rejected(x => { x.events[5].phase = 'drag' })
  rejected(x => { x.events.splice(11, 0, sample('processed', 4, 2, 180, 201000000)) })
  rejected(x => { x.events.splice(11, 0, sample('processed', 3, 80, 18, 201000000)) })
  rejected(x => { x.frames.push({ ...x.frames[0], time: '9223372036854775808' }) })
  rejected(x => { x.events.splice(11, 0, sample('processed', 7, 2, 195, 201000000, '9223372036854775807')) })
  const adjacent = structuredClone(trace)
  adjacent.events.splice(11, 0, sample('processed', 7, 2, 195, 201000000, '1'))
  save('scroll', adjacent)
  verify()
  rejected(x => { x.events[0].sequence = 2 })
  rejected(x => { x.sha = '0'.repeat(40) })
  rejected(x => { x.digest = '0'.repeat(64) })
  save('scroll', trace)
  assert.equal(good.scroll.path, 'W07/scroll.json')
  assert.equal(digest(checked(out, good.scroll)), good.scroll.sha256)
  for (const change of [{ raw: '../scroll.json' }, { platform: 'ios' }, { nativeMomentumSamples: 2 },
    { framesDuringJS: 5 }, { distanceDuringJS: 18 }, { physical: true }, { longTurnNs: '300000000' }]) {
    save('observations', { ...report, ...change })
    assert.throws(verify, { code: 'ERR_ASSERTION' })
  }
  save('observations', report)
  mkdirSync(join(dir, 'copy'))
  save('copy/observations', report)
  save('result', { sha, status: 'PASS', evidence: 'copy/observations.json' })
  assert.throws(verify, { code: 'ERR_ASSERTION' })
  save('result', { sha, status: 'PASS', evidence: 'observations.json' })
  writeFileSync(join(dir, 'fixture.js'), 'changed')
  assert.throws(verify, { code: 'ERR_ASSERTION' })
})

test('derived proof records are immutable and checked on every review', t => {
  const out = temporary(t)
  const original = { sha, count: 3 }, path = 'checks/receipt.json'
  const record = attach({ out }, path, original)
  assert.deepEqual(JSON.parse(checked(out, record)), original)
  assert.throws(() => attach({ out }, path, original), /EEXIST/)
  assert.throws(() => attach({ out, review: true }, path, { ...original, count: 2 }))
  assert.throws(() => attach({ out }, 'checks/../escape', original))
  assert.throws(() => attach({ out, review: true }, 'missing', original))
  writeFileSync(join(out, path), '{}')
  assert.throws(() => checked(out, record), /Changed/)
  assert.throws(() => attach({ out, review: true }, path, original))
})

// A schema-only fixture. Both nested proofs are individually valid, but
// review must bind the one that was submitted to the original verifier.
test('a nested proof cannot be replaced between validation and inclusion', t => {
  const out = temporary(t)
  const dir = join(out, 'nested')
  mkdirSync(dir)
  const options = { out, sha, platform: 'ios', stage: 'w13' }
  const write = (path, value) => attach({ out: dir }, path, value)
  const pin = runners.ios.simulator
  const identity = { sha, engine: 'domport', adapter: 'uikit', device: pin.model,
    osBuild: pin.build, runner: 'receipt-schema-test' }
  const input = write('inputs.json', ['receipt schema only'])
  const trace = write('trace.json', ['execution-start', 'compiled', 'execution-complete'].map((type, i) => ({
    ...identity, type, sequence: i + 1, monotonicNs: String(i + 1), bundleSha256: input.sha256,
    data: i === 2 ? { exit: 0 } : {}, origin: 'schema', surfaceId: '1', generation: '1',
    elementId: null, requestId: null
  })))
  const criteria = Object.fromEntries(matrix.criteria.filter(row => row.check === 'build').map(({ id }) =>
    [id, write(id + '.json', { id, sha, status: 'PASS', assertions: 1, observations: [2] })]))
  const proof = { ...identity, platform: options.platform, stage: options.stage, check: 'build',
    command: 'schema test', host: 'runtime', physical: false, exit: 0, executed: true, fallback: false,
    failed: 0, skipped: 0, flaky: 0, timedOut: 0, input, trace, criteria, log: write('log.json', ['first']) }
  const replacement = { ...proof, log: write('second.json', ['second']) }
  validateProof(dir, proof, proof)
  validateProof(dir, replacement, proof)
  write('proof.json', replacement)
  assert.throws(() => include(options, 'build', 'nested', proof), { code: 'ERR_ASSERTION' })
  const bound = include(options, 'build', 'nested', replacement)
  assert.equal(bound.status, 'PASS')
  assert.equal(bound.sha, sha)
})

test('harness timestamps and suite receipts reject skips, wrong subjects and incomplete execution', async t => {
  const out = join(temporary(t), 'capture')
  const run = new Recorder({ sha, mode: 'test', platform: 'android', stage: 'candidate', out })
  const suite = join(out, 'probe')
  mkdirSync(suite)
  const result = value => writeFileSync(join(suite, 'result.json'), JSON.stringify({
    sha, status: 'PASS', platform: 'android', stage: 'candidate', evidence: 'details.json', ...value
  }))
  result({})
  writeFileSync(join(suite, 'details.json'), '{"assertions":1}')
  await run.step('probe', 'android', () => ({ result: 'probe/result.json' }))
  run.finish()
  assert.equal(stageTimes(out, run.summary).get('probe').exit, 0)
  const input = () => stepRecord(out, run.summary, 'probe')
  assert.equal(input().evidence.path, 'probe/details.json')
  for (const change of [{ sha: '3'.repeat(40) }, { stage: 'main' }, { skipped: 1 }, { platform: 'ios' },
    { flaky: 1 }, { smoke: true }, { fallback: true }, { status: 'NOT RUN' }, { evidence: '../run.json' }]) {
    result(change)
    assert.throws(input)
  }
  result({})
  writeFileSync(join(out, 'probe.log'), '# skipped 1\n', { flag: 'a' })
  assert.throws(input)
  writeFileSync(join(out, 'events.jsonl'), JSON.stringify({ type: 'start', sha, monotonicNs: '1' }))
  assert.throws(() => stageTimes(out, run.summary))
})
