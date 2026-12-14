import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { digest, fixtures, matrix, runners, standards, validateMatrix } from '../harness/evidence.mjs'

// Isolated JSON shape tests only. Never mint a run record, invoke a native
// gate or keep the temporary files. The audit gate separately requires the
// real CLI's successful checkout, toolchain, command, trace and device checks.
function sampleMatrix(t, platform, stage) {
  const root = mkdtempSync(join(tmpdir(), 'domport-shape-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  let counter = 0
  const store = value => {
    const path = 'example-' + ++counter
    const buffer = Buffer.isBuffer(value) ? value : Buffer.from(JSON.stringify(value))
    writeFileSync(join(root, path), buffer)
    return { path, sha256: digest(buffer) }
  }
  const sha = 'a'.repeat(40)
  const expected = { platform, stage, sha }
  const physical = runners[platform].physical
  const identity = { runner: 'schema-test', device: physical.model, osBuild: physical.build ?? physical.fingerprint,
    adapter: platform === 'ios' ? 'uikit' : 'android-view', sha, engine: 'domport' }
  const input = store(readFileSync('contracts/fixtures/render.js'))
  const screen = store(Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=', 'base64'))
  const result = { ...expected, checks: {} }
  const success = data => ({ sha, status: 'PASS', evidence: store(data).path })
  function cell(check, site, mode) {
    const key = [check, site, mode].join('-')
    const steps = check === 'render' ? [
      ['render-read', { width: 300, synchronous: true }],
      ['render-first', { width: 300, creations: 1, batches: 1, nativeObject: 'sample' }],
      ['render-tap', { deliveries: 1, source: 'native' }],
      ['render-update', { width: 200, creations: 0, nativeObject: 'sample' }],
      ['render-idle', { batches: 0 }]
    ] : [['example', { key }]]
    const events = [['execution-start', {}], ...steps, ['execution-complete', { exit: 0 }]]
      .map(([type, data], index) => ({ ...identity, type, data, elementId: '3', requestId: null,
        bundleSha256: input.sha256, origin: 'example', sequence: index + 1,
        monotonicNs: String(index + 1), surfaceId: '1', generation: '1' }))
    const proof = {
      ...expected, ...identity, input, check, mode, case: site, host: 'runtime', physical: true,
      command: 'schema test only', executed: true, exit: 0, failed: 0, skipped: 0, timedOut: 0, flaky: 0,
      fallback: false, log: store(key), trace: store(events), criteria: {}
    }
    if (site) proof.url = 'https://fixture.invalid/' + (site.endsWith('-blog') ? 'blog/' : '')
    if (site || check === 'render') {
      proof.screenshot = screen
      proof.hierarchy = store(['sample'])
    }
    for (const name of {
      wordpress: ['versions', 'responses'], startup: ['samples', 'webview', 'presentation'],
      performance: ['samples', 'webview', 'native', 'counters'], loadingOrder: ['http', 'reference'],
      ota: ['installation', 'recovery']
    }[check] ?? []) proof[name] = store({ name, key })
    for (const { id } of matrix.criteria.filter(c => c.check === check)) {
      const details = { id, sha, status: 'PASS', assertions: 1, observations: [2] }
      if (id.startsWith('conformance.pinned-')) {
        const pin = standards[id.slice('conformance.pinned-'.length)]
        const variant = id => ({ id, status: 'PASS', assertions: 1 })
        const files = Object.fromEntries(pin.mandatory.map((source, index) => [source,
          index < pin.mandatoryVariants - pin.mandatory.length
            ? [variant('a'), variant('b')] : [variant('a')]]))
        Object.assign(details, { files, unsupported: [], exclusions: [], commit: pin.commit,
          inventoryPaths: pin.inventoryPaths, inventorySHA256: pin.inventorySHA256 })
      }
      proof.criteria[id] = store(details)
    }
    return success(proof)
  }
  for (const check of matrix.checks) {
    if (check !== 'wordpress') {
      result.checks[check] = cell(check)
      continue
    }
    const sites = {}
    for (const site of matrix.wordpressCases) {
      const modes = Object.fromEntries(matrix.wordpressModes.map(mode => [mode, cell(check, site, mode)]))
      sites[site] = { ...success(modes), modes }
    }
    result.checks.wordpress = { ...success(sites), cases: sites }
  }
  return { result, validate: () => validateMatrix(root, result, { ...expected, mode: 'full' }) }
}

test('the frozen matrix traverses both stages, both platforms, and every live and replay leaf', t => {
  let primary = 0
  let cases = 0
  let runs = 0
  for (const stage of matrix.stages) for (const platform of matrix.platforms) {
    const { result, validate } = sampleMatrix(t, platform, stage)
    assert.equal(validate().render, fixtures['render.js'])
    primary += Object.keys(result.checks).length
    for (const site of Object.values(result.checks.wordpress.cases)) {
      cases++
      runs += Object.keys(site.modes).length
    }
    const site = result.checks.wordpress.cases['block-split']
    site.modes.replay = site.modes.live
    assert.throws(validate, /mode/)
    delete site.modes.replay
    assert.throws(validate, /inventory/)
    result.checks.startup = result.checks.ota
    assert.throws(validate, /check/)
  }
  assert.deepEqual({ primary, cases, runs }, { primary: 52, cases: 24, runs: 48 })
})
