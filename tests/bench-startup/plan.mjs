import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

export const protocol = JSON.parse(readFileSync(new URL('../../contracts/matrix/performance.json', import.meta.url)))
const versions = {
  'bundled-first-install': 1, 'stable-reentry': 2, 'new-candidate': 3,
  recovery: 2, 'first-acquisition': 2, 'url-cold': 3, 'url-warm': 3
}
assert.deepEqual(Object.keys(versions), protocol.startup)
export const hosts = ['native','webview','domport']
export const ready = name => !name.startsWith('url-') && name !== 'first-acquisition'
export function plan({sha,platform,stage,physical}) {
  assert.match(sha,/^[0-9a-f]{40}$/)
  assert(['ios','android'].includes(platform))
  assert(['integration','w13','candidate','main'].includes(stage))
  assert.equal(typeof physical,'boolean')
  const warmups = physical ? protocol.warmupRuns : 0
  const samples = physical ? protocol.samplesPerCell : 1
  const trials = []
  let cell = 0
  for (const hz of physical ? protocol.refresh.requestedHz : [60]) {
    for (const scenario of protocol.startup) {
      const cache = ['stable-reentry','url-warm'].includes(scenario) ? 'warm-primed' : 'cold-reset'
      const schedules = ready(scenario) ? ['update-unreachable','update-delayed-5000ms'] : ['loopback']
      for (const network of schedules) {
        assert(protocol.network.includes(network) && protocol.cache.includes(cache))
        for (let round=0;round<warmups+samples;round++) {
          for (let column=0;column<hosts.length;column++) {
            const host = hosts[(cell+round+column)%hosts.length]
            trials.push({index:trials.length,cell,round,warmup:round<warmups,host,scenario,
              network,hz,cache,version:versions[scenario]})
          }
        }
        cell++
      }
    }
  }
  return {protocol:1,sha,platform,stage,physical,warmups,samples,trials}
}

export function cells(schedule) {
  const result = []
  for (const trial of schedule.trials) (result[trial.cell] ??= []).push(trial)
  return result
}
