import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const [directory, sha] = process.argv.slice(2)
const load = file => JSON.parse(readFileSync(join(directory, file)))
const fixtures = new URL('../../contracts/fixtures/', import.meta.url)
const digest = data => createHash('sha256').update(data).digest('hex')
const input = JSON.parse(readFileSync(new URL('input.json', fixtures)))
const hashes = JSON.parse(readFileSync(new URL('sha256.json', fixtures)))
const matrix = JSON.parse(readFileSync(new URL('../../contracts/matrix/runners.json', import.meta.url)))
const pinned = matrix.ios.simulator
const bundle = [1, 2, 3].map(i => readFileSync(new URL(`mount-${i}.bin`, fixtures)))
assert.match(sha, /^[a-f0-9]{40}$/)
for (const suite of ['sdk', 'ui']) {
  const summary = load(suite + '.json')
  assert.equal(summary.result, 'Passed')
  assert.ok(summary.passedTests > 0)
  assert.equal(summary.passedTests, summary.totalTestCount)
  assert.equal(summary.skippedTests + summary.expectedFailures + summary.failedTests, 0)
  assert.equal(summary.devicesAndConfigurations.length, 1)
  const { device } = summary.devicesAndConfigurations[0]
  assert.equal(device.platform, 'iOS Simulator')
  assert.equal(device.modelName, pinned.model)
  assert.equal(device.osVersion, pinned.os)
  assert.equal(device.osBuildNumber, pinned.build)
  console.log(suite, summary.passedTests, 'tests passed', device.modelName, device.osBuildNumber)
}
const trace = load('mount-trace.json')
assert.deepEqual(trace.map(x => x.type), ['created', 'tap', 'updated', 'destroyed'])
let timestamp = 0n
for (const [index, entry] of trace.entries()) {
  const { data } = entry
  assert.equal(entry.sha, sha)
  assert.equal(entry.bundleSha256, digest(Buffer.concat(bundle)))
  assert.equal(entry.sequence, index + 1)
  assert.equal(entry.engine, 'contract')
  assert.equal(entry.adapter, 'uikit')
  assert.ok(entry.device && entry.runner && entry.osBuild.includes(pinned.build))
  assert.ok(BigInt(entry.monotonicNs) > timestamp)
  timestamp = BigInt(entry.monotonicNs)
  for (const key of ['surfaceId', 'generation', 'elementId']) {
    assert.equal(entry[key], String(input[key === 'elementId' ? 'viewId' : key]))
  }
  const revision = [1, 1, 2, 3][index]
  assert.equal(data.revision, String(revision))
  assert.equal(data.fixtureSha256, hashes[`mount-${revision}.bin`])
  assert.equal(data.provisional, true)
  assert.equal(data.created, 1)
  assert.equal(data.tapCount, index === 0 ? 0 : 1)
  assert.equal(data.class, index === 3 ? 'none' : 'OverflowBox')
  assert.equal(data.attached, index === 3 ? 0 : 1)
  assert.equal(data.registered, index !== 3)
  assert.equal(data.sameObject, index !== 3)
  assert.equal(data.width, [300, 300, 200, 0][index])
  assert.equal(data.height, index === 3 ? 0 : 48)
}
const tap = trace[1].data
assert.equal(tap.revision, String(input.revision))
assert.ok(Math.abs(tap.x - input.x) < 0.5 && Math.abs(tap.y - input.y) < 0.5)
const attachments = load('attachments/manifest.json').flatMap(x => x.attachments)
for (const step of ['01-created', '02-updated', '02-rotated', '03-destroyed']) {
  for (const suffix of ['.png', '.txt']) {
    const item = attachments.find(a => a.suggestedHumanReadableName.startsWith(step) &&
      a.exportedFileName.endsWith(suffix))
    assert.ok(item, `Missing ${step} ${suffix}`)
    assert.ok(readFileSync(join(directory, 'attachments', item.exportedFileName)).length > 0)
  }
}
console.log('Provisional DPM1 · UIKit', sha, 'bundle', trace[0].bundleSha256)
console.log('One UIView, one tap at', tap.x, tap.y, 'on view', input.viewId,
  '300 → 200 pt with preserved identity, removed and destroyed')
