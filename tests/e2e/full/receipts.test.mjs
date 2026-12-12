import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Recorder } from '../../harness/log.mjs'
import { attach, checked, stageTimes, stepRecord } from './receipts.mjs'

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
