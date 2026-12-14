import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { artifact, fullStages, matrix, validateProof } from '../../../harness/evidence.mjs'
import { inspectDevice, withPhysicalApp } from '../devices/index.mjs'
import { Unavailable } from '../devices/identity.mjs'
import { launcherFocused } from '../../../bench-startup/android/control.mjs'
import { fixtures, folder, plan, root, sha256 } from './assets.mjs'
import { build } from './build.mjs'
import { runGboard, verifyGboard } from './gboard.mjs'
import { rehearsal } from './rehearsal.mjs'
import { verify, verifySimulator } from './verify.mjs'

const links = {
  momentum: ['scroll', 'frame', 'scrolled'], pointer: ['scroll', 'scrolled'],
  hangul: ['keyboard', 'mutation', 'script'], editing: ['edit', 'mutation', 'script'],
  composition: ['keyboard', 'edit', 'script'], accessibility: ['access', 'hierarchy'],
  'assistive-use': ['access', 'hierarchy', 'confirmed'], 'haptic-observation': ['haptic', 'haptic-result', 'perceived']
}

const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim()
function clean(sha) {
  assert.match(sha, /^[a-f0-9]{40}$/)
  assert.equal(git('rev-parse', 'HEAD'), sha)
  assert.equal(git('status', '--porcelain'), '', 'Physical interaction requires a clean checkout')
}

function report(out, name, object) {
  const path = 'interaction/' + name
  const bytes = Buffer.from(JSON.stringify(object) + '\n')
  writeFileSync(join(out, path), bytes, { flag: 'wx', mode: 0o600 })
  return { path, sha256: sha256(bytes) }
}

function traceEvents(common, input, raw) {
  return raw.rows.map((row, index) => ({
    ...common, bundleSha256: input.sha256, sequence: index + 1, monotonicNs: row.ns,
    type: row.name, surfaceId: row.surface, generation: row.generation,
    origin: row.phase === 'feedback' ? 'https://example.test' : 'https://fixture.invalid',
    elementId: row.data.view > 0 ? String(row.data.view) : null, requestId: row.data.request ?? null,
    data: { ...row.data, scene: row.phase, main: row.main }
  }))
}

// Replay the same semantic assertions against an exported result. A summary
// and its hashes alone cannot establish native edits or operator observations.
export function validateInteraction(directory, proof, expected) {
  const { stage, sha, platform } = expected
  validateProof(directory, proof, { stage, sha, platform, check: 'interaction' })
  const read = ref => {
    const bytes = artifact(directory, ref.path)
    assert.equal(sha256(bytes), ref.sha256)
    return JSON.parse(bytes)
  }
  const log = read(proof.log)
  const scripts = read(proof.input)
  assert.deepEqual(scripts, fixtures())
  assert.equal(log.sceneSHA256, sha256(JSON.stringify(scripts)))
  assert.match(log.appId, /^dev\.domport\.interaction\.r[0-9a-f]{32}$/)
  assert.match(log.binary, /^[0-9a-f]{64}$/)
  assert.equal(log.stage, stage)
  assert.equal(log.sha, sha)
  assert.equal(log.platform, platform)
  assert.equal(log.exit, 0)
  assert.deepEqual(proof.native, log.native)
  const raw = read(log.native)
  assert.equal(raw.rows.length, log.rows)
  verify(raw, { scripts, appId: log.appId, nonce: log.appId.slice(-32), sha,
    mode: 'physical', digest: log.sceneSHA256 }, platform)
  const { runner, device, osBuild, adapter, engine } = proof
  const events = traceEvents({ runner, device, osBuild, adapter, engine, sha }, proof.input, raw)
  assert.deepEqual(read(proof.trace), events)
  for (const [id, ref] of Object.entries(proof.criteria)) {
    const detail = read(ref)
    const kinds = links[id.slice('interaction.'.length)]
    assert.deepEqual(detail.observations, events.filter(e => kinds.includes(e.type)).map(e => e.sequence))
    assert.deepEqual(detail.native, proof.native)
  }
}

function proof(context, inputs, identity, binary, raw) {
  const { out, sha, stage, platform } = context
  assert.equal(raw.mode, 'physical')
  verify(raw, inputs, platform)
  const save = (path, data) => report(out, path, data)
  const input = save('input.json', inputs.scripts)
  const native = save('native.json', raw)
  const adapter = platform === 'ios' ? 'uikit' : 'android-view'
  const common = { runner: 'physical-device-lab', device: identity.device, osBuild: identity.osBuild,
    adapter, engine: 'domport', sha }
  const events = traceEvents(common, input, raw)
  const trace = save('trace.json', events)
  const criteria = {}
  for (const entry of matrix.criteria.filter(c => c.check === 'interaction')) {
    const key = entry.id.slice('interaction.'.length)
    const observations = events.filter(e => links[key].includes(e.type)).map(e => e.sequence)
    assert(observations.length > 0)
    criteria[entry.id] = save(key + '.json', {
      id: entry.id, status: 'PASS', sha, observations, assertions: observations.length, native
    })
  }
  const log = save('run.json', { stage, sha, platform, binary, native, adapter,
    appId: inputs.appId, sceneSHA256: inputs.digest, rows: raw.rows.length, exit: 0 })
  const expected = { stage, sha, platform, check: 'interaction' }
  const value = { ...common, ...expected, input, log, native, trace, criteria, physical: true,
    command: 'node tests/e2e/full/interaction/run.mjs --platform ' + platform + ' --stage ' + stage,
    executed: true, exit: 0, host: 'runtime', fallback: false, failed: 0, skipped: 0, flaky: 0, timedOut: 0 }
  validateInteraction(out, value, expected)
  return { status: 'PASS', sha, evidence: save('proof.json', value).path }
}

function checkHome() {
  try {
    const shell = (...args) => execFileSync('adb', ['-s', process.env.DOMPORT_ANDROID_DEVICE, 'shell', ...args],
      { timeout: 10000, stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8' })
    const home = shell('cmd', 'package', 'resolve-activity', '--brief', '-a', 'android.intent.action.MAIN',
      '-c', 'android.intent.category.HOME')
    if (launcherFocused(shell('dumpsys', 'window', 'displays'), home)) return
  } catch {}
  throw new Unavailable('Android home screen unavailable for automatic interaction')
}

// This entry returns exactly one primary matrix cell. Verification of the
// native capture precedes the generic evidence checks and file hashing.
function runSimulator(out, inputs) {
  const dir = join(out, 'interaction/simulator')
  execFileSync(process.execPath, [join(folder, 'simulator.mjs'), '--out', dir,
    '--sha', inputs.sha, '--platform', 'ios', '--stage', 'w13'], {
    cwd: root, input: JSON.stringify(inputs), timeout: 45 * 60 * 1000, stdio: ['pipe', 'ignore', 'ignore']
  })
  const file = 'interaction/simulator/observations.json'
  const bytes = artifact(out, file)
  const data = JSON.parse(bytes)
  const raw = artifact(dir, 'interaction.json')
  verifySimulator(data, inputs, raw)
  return { raw: JSON.parse(raw), binary: data.binary, driver: { path: file, sha256: sha256(bytes) } }
}

export async function interaction(context) {
  const { out, sha, stage, platform, mode = 'physical' } = context
  assert(isAbsolute(out) && matrix.platforms.includes(platform) && fullStages.includes(stage))
  const android = mode === 'handset-auto' || mode === 'android-auto'
  const simulator = mode === 'simulator-auto' || mode === 'simulator-keyboard'
  const keyboard = mode === 'android-keyboard'
  const automated = android || simulator || keyboard
  assert(['physical', 'rehearsal', 'compile'].includes(mode) ||
    ((android || keyboard) && platform === 'android' && stage === 'w13') ||
    (simulator && platform === 'ios' && stage === 'w13'), 'Automatic interaction is limited to W13 on its own platform')
  mkdirSync(out, { recursive: true })
  mkdirSync(join(out, 'interaction'))
  const work = mkdtempSync(join(tmpdir(), 'domport-interaction-'))
  const result = (status, reason, data = {}) => {
    const file = report(out, 'status.json', { stage, platform, sha, mode, status, reason,
      executed: false, physicalObservation: 'NOT RUN', ...data })
    return { status, sha, reason, evidence: file.path }
  }
  try {
    if (mode === 'physical' || mode === 'handset-auto') {
      const available = inspectDevice(platform)
      if (!available.available) return result('UNEXECUTED', available.reason)
      clean(sha)
      if (mode === 'handset-auto') checkHome()
    }
    if (mode === 'android-auto' || simulator || keyboard) clean(sha)
    const inputs = plan(sha, mode)
    const built = simulator ? runSimulator(out, inputs) :
      build({ platform, plan: inputs, work, simulator: mode === 'rehearsal', unsigned: mode === 'compile' })
    const { binary } = built
    if (mode === 'compile') return result('UNEXECUTED', 'Build only', { binary })
    if (automated) {
      const gboard = keyboard ? await runGboard({ plan: inputs, ...built }) : null
      const raw = keyboard ? gboard.raw : simulator ? built.raw : mode === 'android-auto' ? await rehearsal({ platform, plan: inputs, ...built }) :
        await withPhysicalApp({ platform, sha, ...built, appId: inputs.appId }, async session => {
          clean(sha)
          checkHome()
          await session.launch()
          return JSON.parse(await session.read('files/interaction.json', { timeoutMs: 75000 }))
        })
      clean(sha)
      const native = report(out, 'automated.json', raw)
      const references = { native }
      if (simulator) references.driver = built.driver
      if (keyboard) references.driver = report(out, 'gboard.json', gboard.driver)
      try {
        if (keyboard) verifyGboard(gboard.driver, inputs, artifact(out, native.path))
        verify(raw, inputs, platform)
      } catch {
        return result('FAIL', 'Automatic interaction assertions failed', {
          binary, automation: { status: 'FAIL', ...references }
        })
      }
      return result('UNEXECUTED', 'Automation cannot confirm human keyboard use, felt feedback or screen-reader use', {
        binary, automation: { status: 'PASS', ...references }
      })
    }
    if (mode === 'rehearsal') {
      const raw = await rehearsal({ platform, plan: inputs, ...built })
      verify(raw, inputs, platform)
      return result('UNEXECUTED', 'Physical interaction requires a separate handset run', {
        binary, automation: { status: 'PASS', native: report(out, 'rehearsal.json', raw) }
      })
    }
    clean(sha)
    const actual = await withPhysicalApp({ platform, sha, ...built, appId: inputs.appId }, async session => {
      await session.launch()
      const file = (platform === 'ios' ? 'Documents/' : 'files/') + 'interaction.json'
      const bytes = await session.read(file, { timeoutMs: 15 * 60 * 1000 })
      return { identity: session, raw: JSON.parse(bytes) }
    })
    clean(sha)
    if (actual.raw.reason === 'reader-unavailable') return result('UNEXECUTED', 'Screen reader unavailable', {
      binary, partial: report(out, 'partial.json', actual.raw)
    })
    if (actual.raw.reason === 'cancelled') return result('UNEXECUTED', 'Operator cancelled before completion')
    return proof(context, inputs, actual.identity, binary, actual.raw)
  } catch (error) {
    if (error instanceof Unavailable) return result('UNEXECUTED', error.message)
    // Never dump an assertion comparing device data or signing arguments.
    return result('FAIL', 'Interaction application build, execution or evidence validation failed')
  } finally { rmSync(work, { recursive: true, force: true }) }
}
