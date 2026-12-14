import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { fixtures, runners, validateObservation, validateRender } from '../../../tests/harness/evidence.mjs'

const point = JSON.parse(readFileSync(new URL('../../../contracts/fixtures/input.json', import.meta.url)))
const blue = [0, 0, 255, 255]
const red = [255, 0, 0, 255]
export const inputs = [
  { name: 'standard', filename: 'render.js', source: 'contracts/fixtures/render.js',
    hash: fixtures['render.js'], width: 300, changed: 200, color: blue, test: 'testStandard' },
  { name: 'variant', filename: 'variant.js', source: 'platforms/ios/RuntimeTests/App/variant.js',
    hash: '6c041cda990a62f00b70a21822b7998004cee7a1048cc71559d21df58df6e153',
    width: 173, changed: 241, color: red, test: 'testVariant' }
]

function capture(out, name, deviceId, width, changed, color) {
  const directory = join(out, name + '-attachments')
  const files = JSON.parse(readFileSync(join(directory, 'manifest.json'))).flatMap(item => item.attachments)
  const steps = [
    ['01-runtime-first', 'first', width, color],
    ['02-runtime-updated', 'updated', changed, blue],
    ['03-runtime-reloaded', 'reloaded', width, color],
    ['04-runtime-closed', 'disposed', 0]
  ]
  for (const [prefix, action, w, rgba] of steps) {
    for (const ext of ['.txt', '.png']) {
      const hits = files.filter(a => a.suggestedHumanReadableName.startsWith(prefix) &&
        a.exportedFileName.endsWith(ext))
      assert.equal(hits.length, 1, 'Missing or duplicate ' + prefix + ext)
      const [item] = hits
      assert.equal(item.deviceId, deviceId)
      assert.equal(item.isAssociatedWithFailure, false)
      assert.equal(basename(item.exportedFileName), item.exportedFileName)
      const data = readFileSync(join(directory, item.exportedFileName))
      if (ext === '.png') {
        assert.equal(data.subarray(0, 8).toString('hex'), '89504e470d0a1a0a')
        assert(data.readUInt32BE(16) > 0 && data.readUInt32BE(20) > 0)
      } else {
        const tree = data.toString()
        assert.match(tree, /DomportPlayground/)
        assert.doesNotMatch(tree, /WebView/)
        assert.equal(tree.includes('runtime.box'), w !== 0)
        if (w) {
          const sample = tree.match(/^Observed CSS width=([\d.]+) height=([\d.]+) rgba=([\d,]+)\n/)
          assert(sample, 'Missing independent color sample')
          assert.deepEqual([+sample[1], +sample[2], sample[3]], [w, 48, rgba.join(',')])
        }
      }
      writeFileSync(join(out, name + '-' + action + ext), data)
    }
  }
}

export function verifyCase(events, input, { out, runner, sha, deviceId }) {
  const { name, hash, width, changed, color } = input
  const pin = runners.ios.simulator
  assert.deepEqual(events.map(e => e.type), [
    'execution-start', 'render-read', 'render-first', 'ack', 'initial-idle',
    'render-tap', 'input-read', 'render-update', 'ack', 'render-idle',
    'reload-start', 'reload-read', 'reload-first', 'ack', 'stale-input', 'reload-idle',
    'closed', 'execution-complete'
  ])
  const osBuild = events[0].osBuild
  assert(osBuild.includes(pin.build))
  for (const [index, event] of events.entries()) {
    validateObservation(event, {
      runner, sha, bundleSha256: hash, device: pin.model, osBuild, adapter: 'uikit'
    })
    assert.equal(event.sequence, index + 1)
    if (index) assert(BigInt(event.monotonicNs) > BigInt(events[index - 1].monotonicNs))
    assert.equal(event.data.mainThread, true)
    assert.equal(event.surfaceId, String(point.surfaceId))
    assert.equal(event.generation, index < 10 ? '1' : '2')
    assert.equal(event.origin, 'https://fixture.invalid')
    if (![0, 10].includes(index)) assert.equal(event.elementId, String(point.viewId))
  }
  const [start, read, first, ack, initial, tap, reread, update, ack2, idle,
    reload, nextRead, next, ack3, stale, nextIdle, closed, end] = events.map(e => e.data)
  assert.equal(start.registry, 'empty')
  assert(start.documentThread > 0 && start.uiThread > 0)
  assert.notEqual(start.documentThread, start.uiThread)
  assert.deepEqual(start, reload)
  for (const [observed, value, sequence] of [[read, width, '1'], [reread, changed, '2'], [nextRead, width, '1']]) {
    assert.equal(observed.width, value)
    assert.equal(observed.readSequence, sequence)
    assert.equal(observed.synchronous, true)
  }
  for (const [frame, value, rgba, count, receipt, empty, position] of [
    [first, width, color, 1, ack, initial, 3],
    [update, changed, blue, 2, ack2, idle, 8],
    [next, width, color, 1, ack3, nextIdle, 13]
  ]) {
    // The W04 host mounts its axis-aware UIView subclass for every box.
    assert.equal(frame.class, 'OverflowBox')
    assert.equal(frame.attached, true)
    assert.equal(frame.children, 1)
    assert.equal(frame.totalCreations, 1)
    assert.equal(frame.creations, count === 1 ? 1 : 0)
    assert.equal(frame.batches, count)
    assert.equal(frame.revision, String(count))
    assert.equal(frame.width, value)
    assert.equal(frame.height, 48)
    assert(frame.density > 0)
    assert.equal(frame.widthPx, frame.density * value)
    assert.equal(frame.heightPx, frame.density * 48)
    assert.deepEqual(frame.rgba, rgba)
    assert.match(frame.nativeObject, /^[A-F0-9-]{36}$/i)
    assert.equal(receipt.applied, true)
    assert.equal(receipt.released, true)
    assert.equal(receipt.revision, frame.revision)
    assert.equal(receipt.bytes, frame.byteCount)
    assert(receipt.bytes > 40)
    assert.equal(empty.batches, 0)
    assert.equal(empty.totalBatches, count)
    assert.equal(empty.revision, frame.revision)
    assert(BigInt(empty.frameNs) > BigInt(events[position].monotonicNs))
  }
  assert.equal(update.nativeObject, first.nativeObject)
  assert.equal(update.sameObject, true)
  assert.equal(next.sameObject, false)
  assert.notEqual(next.nativeObject, first.nativeObject)
  assert.equal(tap.target, String(point.viewId))
  assert.equal(tap.source, 'native')
  assert.equal(tap.revision, String(point.revision))
  assert.equal(tap.deliveries, 1)
  assert(Math.abs(tap.x - point.x) <= 1 / first.density && Math.abs(tap.y - point.y) <= 1 / first.density)
  assert(BigInt(tap.inputNs) > BigInt(initial.frameNs))
  assert.equal(stale.status, -3)
  assert.equal(stale.oldGeneration, '1')
  assert.equal(stale.width, width)
  assert.equal(stale.batches, 1)
  assert.equal(closed.children, 0)
  assert.equal(closed.detached, true)
  assert.equal(closed.status, 0)
  assert.equal(end.exit, 0)
  assert.equal(end.taps, 1)
  assert.equal(end.disposed, true)
  assert.equal(end.attached, 0)
  if (name === 'standard') validateRender(events)
  capture(out, name, deviceId, width, changed, color)
  return { name, sha256: hash, before: width, after: changed, trace: name + '-trace.json' }
}
