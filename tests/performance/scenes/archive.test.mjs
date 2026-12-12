import assert from 'node:assert/strict'
import { test } from 'node:test'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { digest, runners } from '../../harness/evidence.mjs'
import { protocol } from '../../bench-startup/plan.mjs'
import { webKeys } from '../web/index.mjs'
import { canonical } from '../web/visual.mjs'
import { localKeys, localInput } from './local.mjs'
import { auditCell, calibrationPlan, checkDevice, inputs, reviewScenes, validateScenes } from './archive.mjs'
import { analyzeCell } from './verify.mjs'

const identity = { sha: 'c'.repeat(40), stage: 'integration', platform: 'android', physical: false }
const viewport = { width: 411, height: 820, scale: 2.625 }
const observed = { bounds: [1080,2424], insets: [0,85,0,185],
  content: [1079,2153], remainder: [1,1], scale: 2.625 }
const matrix = key => JSON.parse(readFileSync(new URL('../../../contracts/matrix/'+key+'.json',import.meta.url)))
const tls = n => ({ caSHA256: digest('ca'+n), leafSHA256: digest('leaf'+n),
  notBefore: '2026-01-01T00:00:00Z', notAfter: '2026-01-02T00:00:00Z' })
const json = obj => JSON.stringify(obj) + '\n'
function put(dir, path, data) {
  const value = typeof data === 'string' ? data : json(data)
  writeFileSync(join(dir,path), value)
  return { path, sha256: digest(value) }
}
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(),'domport-scenes-fixture-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const local = {}, web = { ...identity, protocol: 1, engine: 'chromium', purpose: 'physical trial inputs',
    viewport, scenes: {}, dependencies: matrix('sites').web, reference: matrix('browsers').engines.chromium,
    identity: tls(-1), caSHA256: tls(-1).caSHA256 }
  for (const key of [...localKeys,...webKeys]) {
    const [scene,site] = key.split('/')
    const item = { key, scene, site, view: { viewport }, waitsForAPI: false, apiDelayMs: 0 }
    if (localKeys.includes(key)) {
      local[key] = { ...item, network: 'offline', source: 'local', payloadSHA256: digest(localInput(key,viewport)) }
    } else {
      web.scenes[key] = { ...item, network: key === 'streaming' ? 'tail-held' : 'loopback',
        originSHA256: digest('origin'+key), resources: [], payloadSHA256: digest('[]') }
    }
  }
  const record = { ...identity, protocol: 1, device: null, treatment: protocol,
    local: put(dir,'local-scenes.json',local), web: put(dir,'web-scenes.json',web),
    bounds: put(dir,'android-viewport.json',{ ...identity, viewport, observed, binary: digest('bounds') }), cells: [] }
  return { dir, record, web, local }
}

test('original discovery, hardware, origin, payload bytes and pins are required', t => {
  const { dir, record, web, local } = fixture(t)
  assert.equal(inputs(dir, identity, record).plans.length, 32)
  assert.throws(() => inputs(dir, { ...identity, physical: true }, record))
  assert.throws(() => inputs(dir, identity, { ...record, device: {} }))
  assert.throws(() => inputs(dir, identity, { ...record, treatment: { ...protocol, samplesPerCell: 1 } }))
  const changed = { ...web, engine: 'webkit' }
  assert.throws(() => inputs(dir, identity, { ...record, web: put(dir,'web-scenes.json',changed) }))
  put(dir,'web-scenes.json',web)
  local.render.payloadSHA256 = digest('counterfeit')
  assert.throws(() => inputs(dir, identity, { ...record, local: put(dir,'local-scenes.json',local) }))
  for (const platform of ['ios','android']) {
    const { model, os, build, fingerprint } = runners[platform].physical
    const pinned = { platform, available: true, physical: true, model, device: model, os, osBuild: build ?? fingerprint }
    const expected = { platform, physical: true }
    checkDevice(expected, pinned)
    assert.throws(() => checkDevice(expected, { ...pinned, osBuild: 'other' }))
    assert.throws(() => checkDevice(expected, { ...pinned, physical: false }))
  }
})

test('a complete archive of failed launches stays failed and cannot be promoted', t => {
  const { dir, record } = fixture(t)
  const { plans, scenes } = inputs(dir, identity, record)
  const cold = calibrationPlan(plans)
  assert.equal(cold.calibration, true)
  assert.equal(cold.trials.length, 10)
  assert.deepEqual(cold.trials.map(t => t.key), webKeys)
  assert(cold.trials.every((t, i) => t.cell === 0 && t.index === i && t.host === 'webview' &&
    t.source === 'web' && t.cache === 'cold-reset' && !t.warmup))
  const seen = new Set()
  for (const plan of plans) {
    const name = 'cell-'+String(plan.cell).padStart(2,'0')
    const base = join(dir,name)
    mkdirSync(base)
    const { cell, trials } = plan
    const header = { ...identity, cell, viewport, protocol: 1, binary: digest('app'), archive: digest('core') }
    const rows = trials.map(trial => ({ trial, sha: identity.sha, status: 'FAIL', reason: 'Launch failed' }))
    const key = trials[0].key, cert = localKeys.includes(key) ? null : tls(cell)
    const verdict = analyzeCell(rows, plan, scenes[key], cert)
    const templates = { [key]: digest(canonical(scenes[key].view)) }
    const captured = json({...header,templates})+rows.map(row => json({row,controls:{}})).join('')
    const entry = { cell, count: rows.length, binary: header.binary, archive: header.archive, tls: cert, templates,
      plan: put(base,'schedule.json',{ ...plan, templates }), trials: put(base,'trials.jsonl',rows.map(json).join('')),
      sources: put(base,'android-samples.jsonl',captured), analysis: put(base,'analysis.json',verdict) }
    assert.deepEqual(auditCell(base, plan, scenes[key], entry, seen), verdict)
    assert.equal(verdict.status, 'FAIL')
    assert.throws(() => auditCell(base, plan, scenes[key], { ...entry, templates: {} }, new Set()))
    if (cert) assert.throws(() => auditCell(base, plan, scenes[key], entry, seen), /reused/)
    record.cells.push(put(dir,name+'/record.json',entry))
  }
  const source = put(dir,'record.json',record)
  const receipt = { ...identity, status: 'PASS', acceptance: true, record: source, trials: 96,
    evidence: 'analysis.json', report: put(dir,'analysis.json',{status:'PASS'}) }
  put(dir,'result.json',receipt)
  // No calibrated WebView archive. Never substitute a desktop-only result.
  assert.throws(() => validateScenes(dir,identity))
  put(dir,'record.json',{ ...record, cells: record.cells.slice(1) })
  assert.throws(() => reviewScenes(dir,identity))
  put(dir,'record.json',record)
  function replay(plan) {
    const base = join(dir,'cell-'+String(plan.cell).padStart(2,'0'))
    return auditCell(base,plan,scenes[plan.trials[0].key],JSON.parse(readFileSync(join(base,'record.json'))),new Set())
  }
  assert.equal(replay(plans[31]).status,'FAIL')
  appendFileSync(join(dir,'cell-31','android-samples.jsonl'),'\n')
  assert.throws(() => replay(plans[31]))
  rmSync(join(dir,'cell-00','schedule.json'))
  symlinkSync(join(dir,'cell-01','schedule.json'),join(dir,'cell-00','schedule.json'))
  assert.throws(() => replay(plans[0]))
})
