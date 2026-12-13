import assert from 'node:assert/strict'
import { hosts, protocol } from '../../bench-startup/plan.mjs'
import { webKeys, webScenes } from '../web/index.mjs'
import { localKeys } from './local.mjs'

export const keys = [...localKeys, ...webKeys]
assert.deepEqual([...localKeys, ...webScenes, 'ready-local', 'url'], protocol.scenes)
assert.equal(new Set(keys).size, 16)

export function checkIdentity({ sha, platform, stage, physical }) {
  assert.match(sha, /^[0-9a-f]{40}$/)
  assert(['ios', 'android'].includes(platform))
  assert(['integration', 'w13', 'candidate', 'main'].includes(stage))
  assert.equal(typeof physical, 'boolean')
  assert(physical || stage === 'integration', 'Only integration permits a device rehearsal')
}

function descriptor(key, scene, viewport) {
  const [name, site] = key.split('/')
  const local = localKeys.includes(key)
  const network = local ? 'offline' : key === 'streaming' ? 'tail-held' : 'loopback'
  assert.equal(scene.key, key)
  assert.equal(scene.scene, name)
  assert.equal(scene.site, site)
  assert.equal(scene.network, network)
  assert.equal(scene.waitsForAPI, false)
  assert.equal(scene.apiDelayMs, 0)
  assert.match(scene.payloadSHA256, /^[0-9a-f]{64}$/)
  assert.deepEqual(scene.view.viewport, viewport)
  return { key, scene: name, ...(site ? { site } : {}), source: local ? 'local' : 'web',
    network, payloadSHA256: scene.payloadSHA256 }
}

// Diagnostics use the first complete host round in every physical cell.
// Keep the original trial indices, host order and warmup flags.
export function warmupPlan(plan) {
  assert(plan.stage === 'integration' && plan.physical && !plan.calibration)
  const trials = plan.trials.filter(t => t.round === 0)
  assert.deepEqual(trials.map(t => t.host).sort(), hosts.toSorted())
  assert(trials.every((trial, i) => trial.warmup && trial === plan.trials[i]))
  return { ...plan, warmups: 1, samples: 0, warmupsOnly: true, trials }
}

// Drivers receive one cell at a time. Indexing the whole campaign first keeps
// trial numbers and host order stable when an earlier launch is unavailable.
export function schedules(identity, viewport, scenes) {
  checkIdentity(identity)
  const { sha, platform, stage, physical } = identity
  const { width, height, scale } = viewport
  assert([width, height].every(n => Number.isInteger(n) && n > 0 && n <= 4096))
  assert(Number.isFinite(scale) && scale > 0 && scale <= 8)
  assert.deepEqual(Object.keys(scenes).sort(), [...keys].sort())
  const warmups = physical ? protocol.warmupRuns : 0
  const samples = physical ? protocol.samplesPerCell : 1
  const series = []
  let index = 0
  for (const hz of physical ? protocol.refresh.requestedHz : [60]) {
    for (const key of keys) {
      const entry = descriptor(key, scenes[key], viewport)
      for (const cache of protocol.cache) {
        const cell = series.length, trials = []
        for (let round = 0; round < warmups + samples; round++) {
          for (let column = 0; column < hosts.length; column++) {
            const host = hosts[(cell + round + column) % hosts.length]
            trials.push({ index: index++, cell, round, warmup: round < warmups, host,
              ...entry, cache, hz })
          }
        }
        series.push({ protocol: protocol.protocol, sha, platform, stage, physical,
          viewport, cell, warmups, samples, trials })
      }
    }
  }
  return series
}
