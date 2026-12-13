import assert from 'node:assert/strict'
import { test } from 'node:test'
import { gestureTiming, verifyInjection } from './gesture.mjs'

const start = { downMs: 1000, eventMs: 1000, receivedMs: 1004, action: 0, y: 792, history: [] }
const swipe = () => [structuredClone(start),
  { ...start, action: 2, eventMs: 1079, receivedMs: 1243, y: 566, history: [[1030, 724], [1058, 642]] },
  { ...start, action: 1, eventMs: 1105, receivedMs: 1246, y: 490 }]

test('coalesced motion distinguishes native sample gaps from delivery stalls', () => {
  const input = swipe()
  assert.deepEqual(gestureTiming(input, 2), {
    durationMs: 105, arrivalMs: 242, maxInputGapMs: 30, maxArrivalGapMs: 239,
    maxDelayMs: 213, samples: 5, deliveries: 3, distance: 151
  })
  input[2].eventMs = 1246
  const lateUp = gestureTiming(input, 2)
  assert.equal(lateUp.durationMs, 246)
  assert.equal(lateUp.maxInputGapMs, 167)
  assert.equal(lateUp.maxArrivalGapMs, 239)
})

test('a different path, contact, end or malformed coalesced sample cannot certify the swipe', () => {
  for (const change of [
    a => { a[2].y += 6 },
    a => { a[1].downMs++ },
    a => { a[2].action = 3 },
    a => { a[1].history[1][0] = 1091 },
    a => { a[1].history[0][1] = NaN },
    a => { a[1].receivedMs = 1001 },
    a => { a[0].action = 2 },
    a => { a[1].action = 0 }
  ]) {
    const input = swipe()
    change(input)
    assert.throws(() => gestureTiming(input, 2), assert.AssertionError)
  }
})

const deliveries = () => {
  const rows = swipe()
  rows[0].eventMs = 933
  for (const row of rows) row.downMs = 933
  return rows
}
const injection = () => [[0, 933, 792], [2, 1000, 792], [2, 1030, 792 - 302 * 30 / 105],
  [2, 1068, 792 - 302 * 68 / 105], [1, 1105, 490]]
const plan = { from: 792, to: 490, requestedMs: 105 }

test('swipe injection uses original event time across coalesced and delayed deliveries', () => {
  assert.deepEqual(verifyInjection(injection(), deliveries(), plan), {
    injected: 5, maxGapMs: 38, contactMs: 67, movementMs: 105
  })
  const edge = injection()
  edge[2] = [2, 1028, 792 - 302 * 28 / 105]
  assert.deepEqual(verifyInjection(edge, deliveries(), plan), {
    injected: 5, maxGapMs: 40, contactMs: 67, movementMs: 105
  })
})

test('interrupted, substituted or mistimed injection cannot certify a fling', () => {
  for (const change of [
    s => { s.splice(1, 1) },
    s => { s.splice(2, 1) },
    s => { s[0][2]++ },
    s => { s[2][2] += 0.25 },
    s => { s[2][0] = 1 },
    s => { s[1][2] += 0.25 },
    s => { s[1][2] = NaN },
    s => { s[1] = s[2] },
    // Duplicate a real moving sample without altering the stationary contact.
    s => { s.splice(3, 0, [...s[2]]) },
    s => { s[2] = [2, 1027, 792 - 302 * 27 / 105] },
    s => { s[3] = [2, 1068.5, 792 - 302 * 68.5 / 105] },
    (_, m) => { m[0].eventMs-- },
    (_, m) => { m[2].eventMs++ },
    (_, m) => { m[0].y++ },
    (_, m) => { m[2].y++ },
    (s, m) => { m[2].eventMs = s[4][1] = 1104 },
    // Recompute the reported position too. Otherwise the trajectory check
    // alone catches this report even when the timing check is off by one.
    (s, m) => {
      m[2].eventMs = s[4][1] = 1104
      s[4][2] = 792 - 302 * 104 / 105
    }
  ]) {
    const sent = injection(), motion = deliveries()
    change(sent, motion)
    assert.throws(() => verifyInjection(sent, motion, plan), assert.AssertionError)
  }
})
