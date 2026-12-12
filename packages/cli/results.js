import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { PNG } from 'pngjs'
import { digest, json, readRows } from '../../examples/rn/native.mjs'

function visibleWidth(image, frame) {
  const x = Math.round(frame.x)
  const y = Math.round(frame.y + frame.pxHeight / 2)
  assert.ok(x >= 0 && x < image.width && y > 0 && y < image.height)
  let end = x
  while (end < image.width) {
    const p = (image.width * y + end) * 4
    const rgba = image.data.subarray(p, p + 4)
    if (rgba[0] > 18 || rgba[1] > 18 || rgba[2] < 230 || rgba[3] < 245) break
    end++
  }
  return end - x
}

// Validate raw runtime receipts, OS input, actual mounted view and the final
// composited pixels independently. A successful JS load alone proves none of these.
// Expected widths come from the test driver, never from page or trace data.
export function validate(out, metadata, widths = [[300, 200], [300, 200]]) {
  const trace = readFileSync(join(out, 'trace.jsonl'))
  const rows = readRows(trace)
  assert.ok(!rows.some(e => e.type === 'error'), 'Native load failed')
  assert.equal(new Set(rows.map(e => e.host)).size, 1, 'Expected one native host')
  const active = rows.filter(e => e.type !== 'receipt')
  const surface = active[0].surfaceId
  assert.match(surface, /^[1-9]\d*$/)
  assert.ok(active.every(e => e.surfaceId === surface && /^[1-9]\d*$/.test(e.monotonicNs)))
  const events = (type, generation) => active.filter(e => e.type === type &&
    (generation === undefined || e.generation === generation))
  assert.deepEqual(events('mount').map(e => e.generation), [1, 2])
  assert.deepEqual(events('loaded').map(e => e.generation), [1, 2])
  assert.deepEqual(events('disposed').map(e => e.generation), [2])
  assert.deepEqual(events('closed').map(e => e.status), [0])
  assert.deepEqual(events('removed').map(e => [e.detached, e.children]), [[true, 0]])
  assert.equal(active.at(-1).type, 'closed')
  const proofs = {}
  function screen(name) {
    const bytes = readFileSync(join(out, name + '.png'))
    const image = PNG.sync.read(bytes)
    proofs[name] = { sha256: digest(bytes), width: image.width, height: image.height }
    return image
  }
  const sequence = []
  let last
  for (const generation of [1,2]) {
    const mount = events('mount', generation)[0]
    assert.equal(mount.revision, 1)
    const acks = events('ack', generation)
    assert.ok(acks.length > 0 && acks.every(a => metadata.platform === 'ios' ? a.applied : a.released))
    sequence.push(['mount', generation])
    if (!metadata.standard) { screen(generation + '-document'); continue }
    const reads = events('width-read', generation)
    const frames = events('frame', generation)
    const [before, after] = widths[generation - 1]
    assert.deepEqual(reads.map(r => [r.read, r.width, r.synchronous]), [[1,before,true],[2,after,true]])
    assert.deepEqual(acks.map(a => a.revision), [1,2])
    assert.deepEqual(frames.map(f => f.revision), [1,2])
    const id = reads[0].node
    assert.ok(Number.isSafeInteger(id) && id > 0)
    assert.ok(reads.every(r => r.node === id))
    assert.deepEqual(events('tap', generation).map(e => e.node), [id])
    const tap = events('tap', generation)[0]
    assert.ok(active.indexOf(frames[0]) < active.indexOf(tap) && active.indexOf(tap) < active.indexOf(reads[1]))
    assert.ok(frames[0].identity && frames[0].identity === frames[1].identity)
    for (const [index, frame] of frames.entries()) {
      const width = reads[index].width
      assert.equal(frame.node, id)
      assert.ok(frame.scale >= 1 && Math.abs(frame.pxWidth - width * frame.scale) <= 1)
      assert.ok(Math.abs(frame.pxHeight - 48 * frame.scale) <= 1)
      const key = generation + (index === 0 ? '-before' : '-after')
      const measured = visibleWidth(screen(key), frame)
      assert.ok(Math.abs(measured - frame.pxWidth) <= 1, 'Composited pixels disagree with native frame')
      proofs[key].blueWidth = measured
      sequence.push(['width', generation, width])
      if (index === 0) sequence.push(['tap', generation])
    }
    last = frames[1]
  }
  const closed = screen('closed')
  if (last) assert.equal(visibleWidth(closed, last), 0, 'Content remains after disposal')
  sequence.push(['disposed',2],['closed',2])
  const observations = active.map((event, index) => {
    const { type, surfaceId, generation, monotonicNs, ...data } = event
    return { sha:metadata.sha, bundleSha256:metadata.bundleSha256, runner:metadata.runner,
      device:metadata.device, osBuild:metadata.osBuild, engine:'domport', adapter:'rn-' + metadata.platform,
      sequence:index+1, type, surfaceId, generation:String(generation), monotonicNs,
      origin:metadata.origin, elementId:data.node ? String(data.node) : null, requestId:null, data }
  })
  return { traceSha256:digest(trace), proofs, observations, sequence }
}

export function compare(inputs, output) {
  assert.equal(inputs.length, 2, 'Expected two run directories')
  const reports = inputs.map(directory => {
    const result = JSON.parse(readFileSync(join(directory, 'result.json')))
    assert.equal(result.status, 'PASS')
    assert.equal(result.evidence, 'observations.json')
    const { metadata, verified } = JSON.parse(readFileSync(join(directory, result.evidence)))
    assert.equal(result.sha, metadata.sha)
    assert.deepEqual(verified, validate(directory, metadata))
    return { metadata, sequence:verified.sequence }
  })
  const [a,b] = reports
  assert.deepEqual(reports.map(r => r.metadata.platform).sort(), ['android','ios'])
  for (const field of ['sha','bundleSha256','sourceSha256','standard','origin']) {
    assert.equal(a.metadata[field], b.metadata[field], 'Mismatched ' + field)
  }
  assert.deepEqual(a.sequence, b.sequence, 'Platform behavior diverged')
  const comparison = { status:'PASS', sha:a.metadata.sha, bundleSha256:a.metadata.bundleSha256,
    platforms:reports.map(r => r.metadata.platform), sequence:a.sequence }
  json(output, comparison)
  return comparison
}
