import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { colorCount } from '../sites/plain/frame.mjs'
import { marker, scenarios } from '../ordering/probes.mjs'
import { negativeChecks, validate } from '../ordering/validate.mjs'

const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const save = (path, data) => writeFileSync(path, data, { flag: 'wx', mode: 0o600 })
const json = (path, data) => save(path, JSON.stringify(data, null, 2) + '\n')

export async function collect(server, adapter, out, suite = scenarios) {
  const directory = join(out, adapter.engine)
  mkdirSync(directory)
  const results = { engine: adapter.engine, version: adapter.version, cases: {} }
  for (const scenario of suite) {
    const nav = server.start(scenario)
    const frames = []
    const opened = adapter.open(nav.frameURL ?? nav.url)
    // A rejected driver fails immediately even if HTTP never starts.
    const wait = signal => server.wait(nav.id, signal)
    let closed = false
    try {
      const client = await opened
      try {
        const frame = async stage => {
          const deadline = performance.now() + 6500
          const path = scenario + '-' + stage + '.png'
          do {
            const bytes = await client.screenshot()
            const pixels = colorCount(bytes, marker, 5)
            const ns = String(process.hrtime.bigint())
            if (stage === 'css-blocked' || pixels > 2500 || performance.now() >= deadline) {
              save(join(directory, path), bytes)
              frames.push({ stage, ns, pixels, path, sha256: hash(bytes) })
              return
            }
            await delay(40)
          } while (true)
        }
        if (scenario.startsWith('reverse')) {
          await wait('finish:second.css')
          await frame('css-blocked')
          server.release(nav.id, 'css')
        }
        if (scenario.startsWith('stream')) {
          await wait('request:ack.png')
          await frame('pre-eof')
          server.release(nav.id, 'tail')
        }
        const final = ['cache','abort'].includes(scenario) ? 2 : 1
        await wait('report:' + final)
        await frame('complete')
        if (scenario === 'abort') await delay(900)
      } finally {
        await client.close()
      }
      const trace = server.finish(nav.id)
      closed = true
      trace.presentations = frames
      const file = scenario + '.json'
      json(join(directory, file), trace)
      validate(trace)
      if (scenario === 'reverse-early') results.negatives = negativeChecks(trace)
      const events = trace.reports[0].events.map(e => e.name)
      results.cases[scenario] = { trace: file, requests: trace.requests.length,
        responses: trace.responses.length, presentations: frames.length,
        async: events.includes('async') ? (events.indexOf('async') < events.indexOf('DOMContentLoaded')
          ? 'before DOMContentLoaded' : 'after DOMContentLoaded') : undefined }
      console.log(adapter.engine, scenario, 'PASS', results.cases[scenario].async ?? '')
    } catch (error) {
      if (!closed) json(join(directory, scenario + '-failed.json'), server.finish(nav.id))
      throw error
    }
  }
  assert.equal(Object.keys(results.cases).length, suite.length)
  json(join(directory, 'summary.json'), results)
  return results
}
