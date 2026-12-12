import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { stickyPixels } from './pixel.mjs'
import { withSimulator } from '../../platforms/ios/RuntimeTests/simulator.mjs'

process.chdir(fileURLToPath(new URL('../../', import.meta.url)))
const { values } = parseArgs({ options: Object.fromEntries(
  ['out', 'sha', 'platform', 'stage', 'base', 'head'].map(name => [name, { type: 'string' }])) })
const { out, sha, stage, platform } = values
const source = 'tests/scroll/assets/fixture.js'
const script = readFileSync(source)
const digest = createHash('sha256').update(script).digest('hex')
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim()
assert.equal(sha, git('rev-parse', 'HEAD'))
assert.equal(git('status', '--porcelain', '--untracked-files=no'), '', 'Dirty tracked source')
assert(['ios', 'android'].includes(platform))
assert(['integration', 'w13', 'main', 'candidate'].includes(stage))

function verify(trace) {
  assert.equal(trace.sha, sha)
  assert.equal(trace.digest, digest)
  assert.equal(trace.error, '')
  assert.equal(trace.phase, 'Finished')
  assert(trace.same && trace.creationCount >= 71)
  assert.equal(trace.generation, 1)
  assert.deepEqual(trace.taps, [6, 6, 7])
  const script = JSON.parse(trace.output)
  for (const name of ['down', 'capture', 'released', 'clicks', 'output']) assert.equal(script[name], 1, name)
  assert(script.moved >= 1 && script.focus)
  assert.deepEqual(script.nestedFocus, [false, true])
  assert.equal(script.nestedHits.length, 2)
  for (const [offset, position] of script.nestedHits) {
    assert(position > 40 && Math.abs(offset - position - 50) < 2, 'Scrolled hit was not rebased')
  }
  assert.equal(script.cancelled, 2)
  assert.equal(script.touchCancelled, 2)
  assert.equal(script.beforeOuter, 0)
  assert(Math.abs(script.afterScript - 37) < 1)
  assert(script.innerMax > 40 && script.stickyError < 1)
  assert.equal(script.hit.length, 4)
  for (const [index, expected] of [120, 264, 40, 16].entries()) {
    assert(Math.abs(script.hit[index] - expected) < 2, 'Incorrect transformed pointer coordinate ' + index)
  }
  assert(script.blockedMs >= 200 && script.finalPosition > 170)
  assert(trace.events.every(e => e.main))
  assert(trace.frames.every(f => f.main && f.same && f.viewCount === trace.creationCount && Math.abs(f.sticky) < 1))
  const busy = trace.events.find(e => e.phase === 'processed' && e.view === 2 && Number(e.duration) >= 200e6)
  assert(busy, 'Missing independent long document turn')
  const start = BigInt(busy.time)
  const during = event => BigInt(event.time) > start && BigInt(event.time) < start + BigInt(busy.duration)
  const frames = trace.frames.filter(during)
  const motion = trace.events.filter(e => e.view === 2 && e.phase === 'momentum' && during(e))
  assert(frames.length >= 3 && motion.length >= 3, 'Native inertia stalled during JS')
  assert(frames.at(-1).y - frames[0].y > 5)
  const end = trace.events.find(e => e.view === 2 && e.phase === 'end')
  const processed = trace.events.find(e => e.view === 2 && e.phase === 'processedEnd')
  assert(end && end.sequence === processed?.sequence && Math.abs(end.y - script.finalPosition) < 1)
  assert(trace.events.some(e => e.view === 5 && e.phase === 'script' && Math.abs(e.y - 37) < 1))
  assert(trace.events.some(e => e.view === 5 && e.phase === 'processedEnd' && e.y > 40))
  const native = trace.events.filter(e => ['drag', 'momentum', 'end', 'script'].includes(e.phase))
  assert(native.every((e, index) => e.sequence === index + 1))
  return { fixtureSha256: digest, script, longTurnNs: busy.duration, framesDuringJS: frames.length,
    nativeMomentumSamples: motion.length, distanceDuringJS: frames.at(-1).y - frames[0].y,
    physicalObservation: 'NOT RUN', raw: 'scroll.json' }
}

if (platform === 'ios') {
  withSimulator('W07', ({ project, sim, test }) => {
    for (const file of ['RuntimePlayground.swift', 'RuntimeUITests.swift']) {
      copyFileSync(join('tests/scroll/ios', file), join(project, 'platforms/ios/RuntimeTests/App', file))
    }
    copyFileSync(source, join(project, 'contracts/fixtures/render.js'))
    const application = 'dev.domport.playground'
    try {
      const { names, device } = test('scroll', ['testNestedNativeMomentum'], 'RuntimeUITests/testNestedNativeMomentum')
      const app = sim('get_app_container', application, 'app')
      assert(script.equals(readFileSync(join(app, 'render.js'))))
      const trace = join(sim('get_app_container', application, 'data'), 'Documents/scroll.json')
      copyFileSync(trace, join(out, 'scroll.json'))
      const path = join(out, 'scroll-attachments')
      const files = JSON.parse(readFileSync(join(path, 'manifest.json'))).flatMap(row => row.attachments)
      const image = label => join(path, files.find(file =>
        file.suggestedHumanReadableName.startsWith(label + '_') && file.exportedFileName.endsWith('.png')).exportedFileName)
      const colors = stickyPixels(image('first'), image('final'), 3 * (16 + 120), 3 * (125 + 20))
      return { names, device, stickyPixels: colors, ...verify(JSON.parse(readFileSync(trace))) }
    } catch (error) {
      try {
        const trace = join(sim('get_app_container', application, 'data'), 'Documents/scroll.json')
        if (existsSync(trace)) copyFileSync(trace, join(out, 'scroll.json'))
        sim('io', 'screenshot', join(out, 'failure.png'))
      } catch {}
      throw error
    }
  })
} else {
  const { runAndroid } = await import('./android/run.mjs')
  await runAndroid({ out, sha, stage, platform, source, verify })
}
