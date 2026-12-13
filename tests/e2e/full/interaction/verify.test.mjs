import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fixtures, plan, source } from './assets.mjs'
import { interaction } from './index.mjs'
import { verify } from './verify.mjs'

test('staged fixtures include the unmodified haptic entry and linked React renderer', () => {
  const files = fixtures()
  assert.equal(files.feedback, source('examples/web/assets/extensions/app.js'))
  assert.equal(files.requirements, source('examples/web/assets/extensions/domport.requires.json'))
  assert(files.scroll.startsWith(source('tests/scroll/assets/fixture.js')))
  assert.equal(files.reader, source('tests/accessibility/assets/fixture.js'))
  assert(files.react.includes('19.3.1') && files.react.includes('react.dev/errors/'))
  assert(!files.plain.includes('react.dev/errors/'))
  assert.notEqual(files.plain, files.react)
  assert.deepEqual(files, fixtures())
})

test('device absent is unexecuted and cannot create a primary proof', async () => {
  delete process.env.DOMPORT_PHYSICAL_RUN
  for (const platform of ['ios', 'android']) {
    const out = mkdtempSync(join(tmpdir(), 'interaction-negative-'))
    try {
      const cell = await interaction({ out, sha: 'c'.repeat(40), platform, stage: 'w13' })
      assert.equal(cell.status, 'UNEXECUTED')
      const result = JSON.parse(readFileSync(join(out, cell.evidence)))
      assert.equal(result.executed, false)
      assert.equal(result.physicalObservation, 'NOT RUN')
      assert.throws(() => readFileSync(join(out, 'interaction/proof.json')), { code: 'ENOENT' })
    } finally { rmSync(out, { recursive: true, force: true }) }
  }
})

test('no cancelled, stale or automated capture is promoted', () => {
  const expected = plan('a'.repeat(40), 'physical')
  const raw = { ...expected, reason: 'cancelled', rows: [] }
  assert.throws(() => verify(raw, expected, 'ios'), /complete/)
  for (const changed of [{ nonce: 'wrong' }, { appId: 'wrong' }, { mode: 'rehearsal' },
    { sha: 'b'.repeat(40) }, { digest: 'wrong' }]) {
    assert.throws(() => verify({ ...raw, ...changed, reason: 'complete' }, expected, 'android'), { code: 'ERR_ASSERTION' })
  }
})

test('automatic Android input requires explicit device opt-in and stays outside release stages', async () => {
  delete process.env.DOMPORT_PHYSICAL_RUN
  const out = mkdtempSync(join(tmpdir(), 'interaction-automatic-'))
  const request = { out, sha: 'd'.repeat(40), platform: 'android', stage: 'w13', mode: 'handset-auto' }
  try {
    await assert.rejects(interaction({ ...request, platform: 'ios' }), /limited to W13/)
    await assert.rejects(interaction({ ...request, stage: 'candidate' }), /limited to W13/)
    const cell = await interaction(request)
    assert.equal(cell.status, 'UNEXECUTED')
    const status = JSON.parse(readFileSync(join(out, cell.evidence)))
    assert.equal(status.physicalObservation, 'NOT RUN')
    assert.equal(status.automation, undefined)
    assert.throws(() => readFileSync(join(out, 'interaction/proof.json')), { code: 'ENOENT' })
  } finally { rmSync(out, { recursive: true, force: true }) }
})

test('automatic input rejects every human claim and the wrong device record', () => {
  for (const mode of ['android-auto', 'handset-auto']) {
    const expected = plan('b'.repeat(40), mode)
    const raw = { ...expected, reason: 'automated', rows: [], build: 'unknown', model: 'unknown' }
    for (const name of ['confirmed', 'perceived', 'execution-complete']) {
      assert.throws(() => verify({ ...raw, rows: [{ name }] }, expected, 'android'), /operator confirmation/)
    }
    assert.throws(() => verify(raw, expected, 'android'), /unknown/)
    assert.throws(() => verify({ ...raw, reason: 'complete' }, expected, 'android'), /automated/)
    assert.throws(() => verify(raw, { ...expected, mode: 'physical' }, 'android'), /mode/)
  }
})
