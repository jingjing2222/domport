import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { readRows } from '../../../examples/rn/native.mjs'
import { validate } from '../../../packages/cli/results.js'

export function checkLaunches(snapshots, receipts) {
  assert.deepEqual(snapshots.map(v => v.generation), [1, 2])
  const [first, next] = snapshots
  assert.equal(first.process, next.process)
  assert(Number.isInteger(first.process) && first.process > 0)
  assert(!/ticket|localKey|signingKey|test-profile|loopbackCa/i.test(JSON.stringify(snapshots)))
  assert.deepEqual(receipts.filter(v => v.type === 'presented').map(v => v.generation), [1, 2])
  for (const { generation, snapshot, timeNs } of snapshots) {
    assert.equal(snapshot.app, 'catalog')
    assert.equal(snapshot.channel, 'stable')
    assert.equal(snapshot.bundled, 1)
    const events = snapshot.launches.filter(v => v.generation === generation)
    assert(events.every(v => v.version === generation))
    const actions = events.map(v => v.action)
    const terminal = generation === 1 ? 'ready' : 'promoted'
    assert.equal(actions[0], generation === 1 ? 'bundled' : 'candidate')
    assert.equal(actions.at(-1), terminal)
    assert.deepEqual(actions.slice(1, -1).sort(), ['bodyPresented', 'initialized'])
    const view = receipts.find(v => v.type === 'presented' && v.generation === generation)
    assert(events.every(v => String(v.surface) === view.surfaceId))
    const tap = receipts.find(v => v.type === 'tap' && v.generation === generation)
    assert(BigInt(view.monotonicNs) <= BigInt(timeNs) && BigInt(timeNs) < BigInt(tap.monotonicNs))
  }
  assert.deepEqual(snapshots.map(row => row.splashRejected), [true, true])
  assert.deepEqual(first.markers, [])
  assert.deepEqual(next.markers.map(row => row.active), [true, false])
  const presented = receipts.find(v => v.type === 'presented' && v.generation === 2)
  const [issued, retired] = next.markers
  for (const entry of next.markers) {
    assert.deepEqual(Object.keys(entry).sort(), ['active', 'app', 'generation', 'surface', 'timeNs'])
    assert.equal(entry.app, 'catalog')
    assert.equal(entry.surface, presented.surfaceId)
    assert.equal(entry.generation, 2)
  }
  assert(BigInt(first.timeNs) < BigInt(issued.timeNs) && BigInt(issued.timeNs) < BigInt(presented.monotonicNs))
  assert(BigInt(presented.monotonicNs) <= BigInt(retired.timeNs) && BigInt(retired.timeNs) <= BigInt(next.timeNs))
  assert.equal(first.snapshot.staged, 2)
  assert.notEqual(first.snapshot.stable, 2)
  assert(first.snapshot.launches.every(v => v.version === 1))
  assert.equal(next.snapshot.staged, null)
  assert.equal(next.snapshot.stable, 2)
  assert.equal(next.snapshot.launches.filter(v => v.action === 'promoted').length, 1)
  assert.equal(next.snapshot.launches.filter(v => v.action === 'closed' && v.version === 1).length, 1)
  assert(!next.snapshot.launches.some(v => ['crashConfirmed', 'quarantined', 'startupFailed'].includes(v.action)))
}

export function checkRegistered(out, sha, platform, deployment) {
  const raw = name => readFileSync(join(out, name))
  const hardware = JSON.parse(raw('installed.json'))
  assert.equal(hardware.platform, platform)
  assert.equal(hardware.sha, sha)
  assert.equal(hardware.bundleSha256, deployment.bundled)
  const verified = validate(out, { ...hardware, standard: true }, [[300, 250], [180, 130]])
  const launches = readRows(raw('launches.jsonl'))
  const receipts = readRows(raw('trace.jsonl'))
  checkLaunches(launches, receipts)
  const altered = fn => {
    const copy = structuredClone(launches)
    fn(copy)
    assert.throws(() => checkLaunches(copy, receipts))
  }
  altered(rows => rows[1].process++)
  altered(rows => { rows[1].splashRejected = false })
  altered(rows => rows[1].markers.pop())
  altered(rows => { rows[1].markers[0].generation = 1 })
  altered(rows => { rows[0].snapshot.stable = 2 })
  altered(rows => { rows[1].snapshot.launches = rows[1].snapshot.launches.filter(v => v.action !== 'bodyPresented') })
  const { requests, channel } = deployment
  assert(requests.every(v => v.method === 'GET' && !v.authenticated && !v.cookies &&
    [channel, deployment.package].includes(v.url)))
  assert.equal(requests[0].url, channel)
  assert.equal(requests[0].status, 200)
  assert.deepEqual(requests.filter(v => v.url === deployment.package).map(v => v.status), [200])
  return { hardware, ...verified, launches, deployment }
}
