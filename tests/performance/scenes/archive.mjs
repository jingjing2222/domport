import assert from 'node:assert/strict'
import { appendFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, isAbsolute } from 'node:path'
import { artifact, digest, runners } from '../../harness/evidence.mjs'
import { git } from '../../harness/log.mjs'
import { inspectDevice } from '../../e2e/full/devices/index.mjs'
import { Unavailable } from '../../e2e/full/devices/identity.mjs'
import { protocol } from '../../bench-startup/plan.mjs'
import { viewportAndroid, runAndroid, verifyAndroid, viewportOf as androidBounds } from '../android/index.mjs'
import { viewportIOS, runIOS, verifyIOS } from '../ios/scenes/index.mjs'
import { viewportOf as iosBounds } from '../ios/scenes/verify.mjs'
import { prepareWeb, renewWebIdentity, webKeys } from '../web/index.mjs'
import { canonical } from '../web/visual.mjs'
import { installCalibration, verifyCalibration, verifyCalibratedTrial } from '../web/calibration.mjs'
import { prepareLocal, installLocal, localKeys, localInput } from './local.mjs'
import { checkIdentity, schedules, warmupPlan } from './schedule.mjs'
import { analyzeCell } from './verify.mjs'
import { trialJournal, verifyTrialJournal } from './journal.mjs'

const drivers = {
  ios: { viewport: viewportIOS, run: runIOS, verify: verifyIOS, bounds: iosBounds },
  android: { viewport: viewportAndroid, run: runAndroid, verify: verifyAndroid, bounds: androidBounds }
}
const sha256 = /^[0-9a-f]{64}$/
const matrix = name => JSON.parse(readFileSync(new URL('../../../contracts/matrix/' + name + '.json', import.meta.url)))
const line = value => JSON.stringify(value) + '\n'
const id = ({ sha, stage, platform, physical }) => ({ sha, stage, platform, physical })
const location = cell => 'cell-' + String(cell).padStart(2, '0')
const reference = (out, path) => ({ path, sha256: digest(artifact(out, path)) })

function save(out, path, data) {
  const bytes = line(data)
  writeFileSync(join(out, path), bytes, { mode: 0o600, flag: 'wx', flush: true })
  return { path, sha256: digest(bytes) }
}

function bytes(out, path, ref) {
  assert(lstatSync(join(out, path)).isFile())
  const data = artifact(out, path)
  assert.deepEqual(ref, { path, sha256: digest(data) }, 'Changed archive member ' + path)
  return data
}
const read = (out, path, ref) => JSON.parse(bytes(out, path, ref))

export function checkDevice(identity, device) {
  const { platform, physical } = identity
  if (!physical) return assert.equal(device, null)
  const { model, os, build, fingerprint } = runners[platform].physical
  assert.deepEqual(device, { platform, available: true, physical: true, device: model, model,
    os, osBuild: build ?? fingerprint })
}

function checkTLS(identity, seen) {
  for (const field of ['caSHA256', 'leafSHA256']) {
    const value = identity[field]
    assert.match(value, sha256)
    assert(!seen.has(value), 'A server identity was reused')
    seen.add(value)
  }
  assert(Date.parse(identity.notBefore) < Date.parse(identity.notAfter))
}

export function inputs(out, identity, record) {
  checkIdentity(identity)
  const { platform, sha, stage, physical } = identity
  assert.equal(record.protocol, 1)
  assert.deepEqual(id(record), id(identity))
  assert.deepEqual(record.treatment, protocol)
  checkDevice(identity, record.device)
  const captured = read(out, platform + '-viewport.json', record.bounds)
  assert.match(captured.binary, sha256)
  for (const [key, value] of Object.entries({ sha, stage, physical })) assert.equal(captured[key], value)
  const viewport = drivers[platform].bounds(captured.observed)
  assert.deepEqual(viewport, captured.viewport)
  const local = read(out, 'local-scenes.json', record.local)
  assert.deepEqual(Object.keys(local).sort(), localKeys.toSorted())
  for (const key of localKeys) {
    assert.equal(digest(localInput(key, viewport)), local[key].payloadSHA256)
    assert.equal(local[key].source, 'local')
  }
  const web = read(out, 'web-scenes.json', record.web)
  const engine = platform === 'ios' ? 'webkit' : 'chromium'
  assert.equal(web.protocol, 1)
  assert.equal(web.purpose, 'physical trial inputs')
  for (const [key, value] of Object.entries({ sha, stage, platform, engine })) assert.equal(web[key], value)
  assert.deepEqual(web.viewport, viewport)
  assert.deepEqual(web.reference, matrix('browsers').engines[engine])
  assert.deepEqual(web.dependencies, matrix('sites').web)
  assert.equal(web.caSHA256, web.identity.caSHA256)
  const seen = new Set()
  checkTLS(web.identity, seen)
  assert.deepEqual(Object.keys(web.scenes).sort(), webKeys.toSorted())
  for (const scene of Object.values(web.scenes)) {
    assert.match(scene.originSHA256, sha256)
    assert.equal(digest(canonical(scene.resources)), scene.payloadSHA256)
  }
  const scenes = { ...local, ...web.scenes }
  return { scenes, viewport, seen, plans: schedules(identity, viewport, scenes) }
}


// Use a separate cold WebView pass to establish the actual device's layout.
// Its rows, recipe hashes and peer identity never enter the measured series.
export function calibrationPlan(plans) {
  const first = plans[0]
  const trials = webKeys.map((key, index) => {
    const cell = plans.find(s => s.trials[0].key === key &&
      s.trials[0].cache === 'cold-reset' && s.trials[0].hz === 60)
    assert(cell)
    const trial = cell.trials.find(t => t.host === 'webview' && t.round === 0)
    assert(trial && trial.source === 'web')
    return { ...trial, cell: 0, index, warmup: false }
  })
  return { ...first, cell: 0, calibration: true, warmups: 0, samples: 1, trials }
}

function calibrate(out, plans, scenes, record, seen, device) {
  const dir = join(out, 'calibration')
  const plan = calibrationPlan(plans)
  const { sha, stage, platform, physical, viewport } = plan
  assert.deepEqual(record.templates, templates(plan, scenes))
  const rows = nativeRows(dir, plan, record, seen)
  const recipes = read(dir, 'recipes.json', record.recipes)
  const web = Object.fromEntries(webKeys.map(key => [key, scenes[key]]))
  const verified = verifyCalibration({ sha, stage, platform, physical, viewport, scenes: web,
    recipes, rows, identity: record.tls, device })
  return { scenes: { ...scenes, ...verified.scenes }, provenance: verified.provenance }
}

function replayCalibration(out, { plans, scenes, seen }, record) {
  const data = read(out, 'calibration/record.json', record.calibration)
  const result = calibrate(out, plans, scenes, data, seen, record.device)
  assert.deepEqual(read(out, 'calibration/provenance.json', data.provenance), result.provenance)
  return result
}

async function collectCalibration({ out, web, plans, scenes, seen, device, track }) {
  const dir = join(out, 'calibration')
  mkdirSync(dir, { mode: 0o700 })
  const plan = calibrationPlan(plans)
  const peer = renewWebIdentity(web)
  try {
    const recipes = installCalibration({ assets: peer.assets, scenes: peer.scenes })
    const data = await capture(dir, plan, peer.assets, peer.identity, track)
    data.recipes = save(dir, 'recipes.json', recipes)
    const result = calibrate(out, plans, scenes, data, seen, device)
    data.provenance = save(out, 'calibration/provenance.json', result.provenance)
    return { ...result, ref: save(out, 'calibration/record.json', data) }
  } finally {
    peer.dispose()
  }
}

function calibratedPeer(web, scenes) {
  const peer = renewWebIdentity(web)
  try {
    // Only the private copy of the view descriptors changes. The URL,
    // payload, response graph and network schedule stay byte-identical.
    const viewPath = join(peer.assets, 'views.json')
    assert(lstatSync(viewPath).isFile())
    assert.deepEqual(JSON.parse(readFileSync(viewPath)), web.scenes)
    writeFileSync(viewPath, line(Object.fromEntries(webKeys.map(key => [key, scenes[key]]))),
      { flag: 'w', mode: 0o600 })
    return peer
  } catch (error) {
    peer.dispose()
    throw error
  }
}

function templates(plan, scenes) {
  const keys = [...new Set(plan.trials.map(t => t.key))]
  return Object.fromEntries(keys.map(key => [key, digest(canonical(scenes[key].view))]))
}

function nativeRows(out, schedule, record, seen) {
  const { cell, platform, trials } = schedule
  assert(lstatSync(out).isDirectory())
  assert.equal(record.cell, cell)
  assert.equal(record.count, trials.length)
  assert.match(record.binary, sha256)
  assert.match(record.archive, sha256)
  assert.deepEqual(read(out, 'schedule.json', record.plan), { ...schedule, templates: record.templates })
  if (trials[0].source === 'local') assert.equal(record.tls, null)
  else checkTLS(record.tls, seen)
  const source = bytes(out, 'trials.jsonl', record.trials)
  assert.equal(source.at(-1), 10, 'Truncated trial journal')
  const raw = source.toString('utf8').slice(0, -1).split('\n').map(row => JSON.parse(row))
  assert.equal(raw.length, record.count)
  if (platform === 'ios') assert(lstatSync(join(out, 'ios')).isDirectory())
  const rows = drivers[platform].verify({ out, schedule, record, rows: raw })
  assert.equal(rows.length, raw.length)
  return rows
}

export function auditCell(out, schedule, scene, record, seen, provenance, device) {
  assert.deepEqual(record.templates, templates(schedule, { [scene.key]: scene }))
  const rows = nativeRows(out, schedule, record, seen)
  // An invalid journal or template is fatal above. A valid capture that
  // disagrees with the calibrated device, viewport or font set fails its
  // own cell. Keep the journal and continue all other scheduled cells.
  return analyzeCell(rows, schedule, scene, record.tls, row => {
    if (row.trial.source === 'web' && row.status === 'PASS') {
      const view = verifyCalibratedTrial({ row, provenance, device })
      assert.equal(view, digest(canonical(scene.view)), 'Uncalibrated measured view')
    }
  })
}

// Rebuild treatment and re-read original native captures. A computed verdict
// or a copied list of measurements is never used as the source of a trial.
export function reviewScenes(out, identity) {
  return replayScenes(out, identity, false)
}

function replayScenes(out, identity, warmupsOnly) {
  const record = JSON.parse(artifact(out, warmupsOnly ? 'warmups.json' : 'record.json'))
  const source = inputs(out, identity, record)
  const { viewport, plans, seen } = source
  assert.equal(record.cells.length, plans.length)
  const { scenes, provenance } = replayCalibration(out, source, record)
  const results = (warmupsOnly ? plans.map(warmupPlan) : plans).map(plan => {
    const name = location(plan.cell)
    const entry = read(out, name + '/record.json', record.cells[plan.cell])
    const dir = join(out, name)
    const verdict = auditCell(dir, plan, scenes[plan.trials[0].key], entry, seen, provenance, record.device)
    assert.deepEqual(read(dir, 'analysis.json', entry.analysis), verdict)
    return verdict
  })
  const total = results.reduce((n, r) => n + r.recorded, 0)
  const failed = results.filter(r => r.status === 'FAIL').map(r => r.cell)
  const blocked = results.filter(r => r.status === 'BLOCKED').map(r => r.cell)
  const status = failed.length ? 'FAIL' : blocked.length || !identity.physical ? 'BLOCKED' : 'PASS'
  return { ...id(identity), status, viewport, device: record.device, total, failed, blocked, results }
}

export function validateScenes(out, identity) {
  const analysis = reviewScenes(out, identity)
  const receipt = JSON.parse(artifact(out, 'result.json'))
  assert.deepEqual(read(out, 'analysis.json', receipt.report), analysis)
  assert.deepEqual(receipt, {
    ...id(identity), status: analysis.status, report: reference(out, 'analysis.json'),
    record: reference(out, 'record.json'), trials: analysis.total,
    acceptance: identity.physical && analysis.status === 'PASS', evidence: 'analysis.json'
  })
  return analysis
}

function requireBuild(sha) {
  assert.equal(git('rev-parse', 'HEAD'), sha)
  assert.equal(git('status', '--porcelain'), '', 'The measured checkout must be clean')
}
function deviceFor(identity) {
  if (!identity.physical) return null
  const device = inspectDevice(identity.platform)
  if (!device.available) throw new Unavailable(device.reason)
  checkDevice(identity, device)
  return device
}
function localAssets(scenes) {
  const assets = mkdtempSync(join(tmpdir(), 'domport-local-scenes-'))
  const dispose = () => rmSync(assets, { recursive: true, force: true })
  try {
    installLocal(assets, scenes)
    return { assets, identity: null, dispose }
  } catch (error) {
    dispose()
    throw error
  }
}

async function capture(dir, plan, assets, tls, track) {
  const { cell, viewport, platform, trials } = plan
  const views = JSON.parse(readFileSync(join(assets, 'views.json')))
  const selected = templates(plan, views)
  const scheduled = { ...plan, templates: selected }
  const pin = save(dir, 'schedule.json', scheduled)
  const journal = trialJournal(dir, plan)
  track({ dir, plan, journal })
  const native = await drivers[platform].run({ ...id(plan), out: dir, assets,
    schedule: scheduled, viewport, onTrial: journal.append })
  const snapshot = journal.snapshot()
  assert.equal(snapshot.count, trials.length)
  return { cell, plan: pin, tls, ...native, templates: selected,
    trials: { path: 'trials.jsonl', sha256: snapshot.sha256 } }
}

async function executeCell({ out, plan, scenes, assets, tls, seen, provenance, device, track }) {
  const { cell } = plan
  const dir = join(out, location(cell))
  mkdirSync(dir, { mode: 0o700 })
  const record = await capture(dir, plan, assets, tls, track)
  const scene = scenes[plan.trials[0].key]
  const verdict = auditCell(dir, plan, scene, record, seen, provenance, device)
  record.analysis = save(dir, 'analysis.json', verdict)
  const ref = save(out, location(cell) + '/record.json', record)
  return { ref, verdict }
}

// A commit change invalidates a series. Keep records append-only so an
// interrupted device session remains inspectable and cannot be topped up.
export async function runScenes(options) {
  return collectScenes(options, false)
}

export async function runSceneWarmups(options) {
  assert(options.stage === 'integration' && options.physical === true, 'Use an explicit physical integration run')
  return collectScenes(options, true)
}

async function collectScenes({ out, sha, stage, platform, physical = stage !== 'integration',
  onProgress = () => {} }, warmupsOnly) {
  const identity = { sha, stage, platform, physical }
  checkIdentity(identity)
  assert(isAbsolute(out))
  requireBuild(sha)
  mkdirSync(out, { mode: 0o700 })
  const event = (type, details = {}) => appendFileSync(join(out, 'execution.jsonl'),
    line({ type, ...identity, monotonicNs: String(process.hrtime.bigint()), ...details }),
    { mode: 0o600, flush: true })
  const record = { protocol: 1, ...identity, treatment: protocol, cells: [] }
  event('prepare', { warmupsOnly })
  let web, local, pending
  const track = value => { pending = value }
  try {
    record.device = deviceFor(identity)
    const viewport = await drivers[platform].viewport({ out, ...identity })
    record.bounds = reference(out, platform + '-viewport.json')
    const originals = await prepareLocal(viewport, platform)
    record.local = save(out, 'local-scenes.json', originals)
    local = localAssets(originals)
    web = await prepareWeb({ out, ...identity, viewport })
    record.web = reference(out, 'web-scenes.json')
    const source = inputs(out, identity, record)
    const { plans, seen } = source
    event('calibration-begin')
    const { scenes, provenance, ref } = await collectCalibration({ out, web, ...source, device: record.device, track })
    pending = undefined
    record.calibration = ref
    event('calibration-end', { ref, count: webKeys.length })
    save(out, 'inputs.json', record)
    for (const plan of warmupsOnly ? plans.map(warmupPlan) : plans) {
      requireBuild(sha)
      assert.deepEqual(deviceFor(identity), record.device)
      const peer = plan.trials[0].source === 'local' ? local : calibratedPeer(web, scenes)
      let completed
      try {
        event('begin', { cell: plan.cell, key: plan.trials[0].key })
        completed = await executeCell({ out, plan, scenes, assets: peer.assets, tls: peer.identity, seen,
          provenance, device: record.device, track })
      } finally {
        if (peer !== local) peer.dispose()
      }
      const { ref, verdict } = completed
      record.cells.push(ref)
      pending = undefined
      const progress = { cell: plan.cell, cells: plans.length, rows: verdict.recorded,
        key: verdict.key, status: verdict.status, record: ref }
      event('cell', progress)
      await onProgress(progress)
    }
    requireBuild(sha)
    if (warmupsOnly) {
      // These files have a distinct schema and names. No acceptance record
      // or percentile comparison can be created by this execution path.
      const index = save(out, 'warmups.json', record)
      const report = replayScenes(out, identity, true)
      assert(report.status !== 'PASS')
      const receipt = { ...identity, warmupsOnly: true, acceptance: false, status: report.status,
        report: save(out, 'warmup-analysis.json', report), index, trials: report.total,
        evidence: 'warmup-analysis.json' }
      save(out, 'warmup-result.json', receipt)
      event('finished', { status: report.status, trials: report.total, warmupsOnly: true })
      return receipt
    }
    const complete = save(out, 'record.json', record)
    const report = reviewScenes(out, identity)
    const receipt = { ...identity, status: report.status, report: save(out, 'analysis.json', report),
      record: complete, trials: report.total, acceptance: physical && report.status === 'PASS',
      evidence: 'analysis.json' }
    save(out, 'result.json', receipt)
    event('finished', { status: report.status, trials: report.total })
    return receipt
  } catch (error) {
    const partial = pending?.journal.snapshot()
    if (partial?.count) {
      try {
        verifyTrialJournal(pending.dir, pending.plan, partial)
        partial.verified = true
      } catch {
        partial.verified = false
      }
    }
    const blocked = (error instanceof Unavailable || error.code === 'DOMPORT_UNAVAILABLE') &&
      !(partial?.failed || partial?.verified === false)
    const reason = blocked ? error.message : 'Capture or independent validation failed'
    const receipt = { ...identity, status: blocked ? 'BLOCKED' : 'FAIL', reason,
      completedCells: record.cells.length, acceptance: false, evidence: 'execution.jsonl' }
    if (partial?.count) receipt.partial = partial
    event('interrupted', { status: receipt.status, completedCells: record.cells.length, reason })
    save(out, 'incomplete.json', receipt)
    if (!blocked) throw error
    return receipt
  } finally {
    local?.dispose()
    web?.dispose()
  }
}
