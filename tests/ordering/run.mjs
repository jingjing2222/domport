import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { parseArgs } from 'node:util'
import { matrix, run, sha256 } from '../sites/wordpress/assets.mjs'
import { ios } from '../reference-browser/ios.mjs'
import { android } from '../reference-browser/android.mjs'
import { references } from '../reference-browser/desktop.mjs'
import { scenarios } from './probes.mjs'
import { withProbes } from './server.mjs'

const { values } = parseArgs({ options: Object.fromEntries(
  ['platform','stage','sha','out','base','head'].map(key => [key, { type: 'string' }])) })
const { platform, stage, sha, out } = values
assert.ok(['ios','android'].includes(platform))
assert.ok(['integration','w13','candidate','main'].includes(stage))
assert.ok(isAbsolute(out))
assert.equal(sha, run('git', ['rev-parse','HEAD']).toString().trim())
assert.equal(run('git', ['status','--porcelain','--untracked-files=no']).length, 0)
mkdirSync(out, { mode: 0o700 })
const json = (name, data) => writeFileSync(join(out, name), JSON.stringify(data, null, 2) + '\n',
  { flag:'wx', mode:0o600 })
const pins = matrix('browsers')
const host = matrix('runners').runner

function provision() {
  assert.equal(process.platform, 'darwin')
  assert.equal(process.arch, host.arch)
  assert.equal(run('sw_vers', ['-buildVersion']).toString().trim(), host.build)
  const browsers = process.env.PLAYWRIGHT_BROWSERS_PATH ?? join(homedir(), 'Library/Caches/ms-playwright')
  for (const engine of Object.values(pins.engines)) {
    for (const file of Object.keys(engine.sha256)) assert.ok(existsSync(join(browsers, file)))
  }
  if (platform === 'ios') assert.match(process.env.DOMPORT_SIMULATOR ?? '', /^[a-f0-9-]{36}$/i)
  else assert.match(process.env.ANDROID_SERIAL ?? '', /^emulator-\d+$/)
}

function crossCheck(observations) {
  assert.equal(Object.keys(observations).length, 3)
  const results = {}
  for (const scenario of scenarios) {
    let first
    const comparison = {}
    for (const result of Object.values(observations)) {
      const { engine, cases, negatives } = result
      assert.equal(negatives.length, 10)
      const data = readFileSync(join(out, engine, cases[scenario].trace))
      const trace = JSON.parse(data)
      const events = trace.reports.map(r => r.events.map(item => item.name).sort())
      first ??= events
      assert.deepEqual(events, first, 'Different event inventory for ' + scenario)
      for (const frame of trace.presentations) {
        assert.equal(sha256(readFileSync(join(out, engine, frame.path))), frame.sha256)
      }
      comparison[engine] = { sha256: sha256(data), async: cases[scenario].async,
        oldRequest: trace.responses.find(entry => entry.name === 'abandoned.js')?.event }
    }
    results[scenario] = comparison
  }
  return results
}

let phase = 'provision'
try {
  provision()
  phase = 'references'
  const summary = await withProbes(async server => {
    const desktop = await references(server, out)
    phase = 'system-webview'
    const system = await (platform === 'ios' ? ios : android)(server, out)
    phase = 'compare'
    const engines = { ...desktop, [system.engine]: system }
    return { sha, platform, stage, role: 'browser-reference', host: pins.environment,
      enginePins: pins.engines, engines, comparisons: crossCheck(engines) }
  }, { timeout: 25_000 })
  json('observations.json', summary)
  json('result.json', { sha, platform, stage, status: 'PASS', evidence: 'observations.json' })
} catch (error) {
  const status = phase === 'provision' ? 'BLOCKED' : 'FAIL'
  json('result.json', { sha, platform, stage, status, phase, error: error.name })
  if (status === 'FAIL') throw error
  console.error('S07 requires a pinned macOS reference host, browser binaries and isolated target')
}
