import assert from 'node:assert/strict'
import { join } from 'node:path'
import { verifyEngine } from '../../performance/engine/index.mjs'
import { validateScenes } from '../../performance/scenes/archive.mjs'
import { validateStartup } from '../../bench-startup/archive.mjs'
import { aggregate, attach, include, read, ref } from './receipts.mjs'

const identity = ({ platform, stage, sha }) => ({ platform, stage, sha, physical: true })

export function launch(options) {
  const dir = join(options.out, 'O06')
  const result = read(dir, 'result.json')
  const key = identity(options)
  assert.deepEqual(result, { ...key, status: 'PASS', evidence: 'proof.json' })
  return include(options, 'startup', 'O06', validateStartup(dir, key))
}

export function performance(options) {
  const { out, summary, platform } = options
  const key = identity(options)
  const engine = join(out, 'counters')
  const actual = verifyEngine({ ...key, out: engine })
  assert.deepEqual(read(engine, 'result.json'), actual)
  assert.equal(actual.status, 'PASS')
  assert.equal(actual.physical, true)
  assert.equal(actual.diagnostic, false)
  const first = read(engine, 'engine.json').react.rows.find(row => !row.warmup)
  assert(Number.isSafeInteger(first.surface) && first.surface > 0)
  assert(Number.isSafeInteger(first.generation) && first.generation > 0)
  const actor = { runner: summary.runner, device: actual.device, osBuild: actual.osBuild,
    adapter: platform === 'ios' ? 'uikit' : 'android-view', physical: true,
    source: ref(out, 'counters/engine.json'), origin: 'https://frameworks.invalid',
    surfaceId: String(first.surface), generation: String(first.generation) }
  const analysis = validateScenes(join(out, 'scenes'), key)
  assert.equal(analysis.status, 'PASS')
  assert.equal(analysis.device.device, actual.device)
  assert.equal(analysis.device.osBuild, actual.osBuild)
  assert.deepEqual(analysis.failed, [])
  assert.deepEqual(analysis.blocked, [])
  const samples = ref(out, 'scenes/record.json')
  const record = read(out, samples.path)
  const input = attach(options, 'checks/performance/workloads.json', {
    native: ref(out, 'counters/engine-input.json'), local: ref(out, 'scenes/local-scenes.json'),
    remote: ref(out, 'scenes/web-scenes.json'), protocol: record.treatment
  })
  const files = record.cells.map((file, cell) => {
    const path = 'scenes/cell-' + String(cell).padStart(2, '0') + '/record.json'
    const source = ref(out, path)
    assert.equal(file.sha256, source.sha256)
    const entry = read(out, path)
    return { cell, source, trials: entry.trials, original: entry.sources, plan: entry.plan }
  })
  // Matched peers share a single interleaved capture per cell. Retain
  // separate native and WebView indices into those original rows.
  const peer = host => attach(options, 'checks/performance/' + host + '.json', {
    host, cells: files, analysis: ref(out, 'scenes/analysis.json'), trials: analysis.total
  })
  const counters = attach(options, 'checks/performance/counters.json', {
    report: ref(out, 'counters/result.json'), samples: actor.source,
    device: ref(out, 'counters/engine-device.json'), metrics: actual
  })
  return aggregate(options, 'performance', { input, subject: actor,
    extra: { samples, webview: peer('webview'), native: peer('native'), counters },
    dependencies: ({ id }) => ['performance.latency', 'performance.memory'].includes(id)
      ? ['scenes'] : ['counters', 'scenes'] })
}
