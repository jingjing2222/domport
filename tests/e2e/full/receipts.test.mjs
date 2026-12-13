import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Recorder } from '../../harness/log.mjs'
import { matrix, runners, validateProof } from '../../harness/evidence.mjs'
import { attach, checked, include, stageTimes, stepRecord } from './receipts.mjs'

const sha = '1'.repeat(40)
function temporary(t) {
  const root = mkdtempSync(join(tmpdir(), 'domport-archive-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}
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
