import assert from 'node:assert/strict'
import { test } from 'node:test'
import { gestureTiming } from './gesture.mjs'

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
