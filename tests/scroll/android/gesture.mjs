import assert from 'node:assert/strict'

// The input dispatcher and the probe use Android uptime in milliseconds.
// These diagnostics do not substitute delivery or input time for a frame.
export function gestureTiming(motion, density) {
  assert(Number.isFinite(density) && density > 0)
  assert(Array.isArray(motion) && motion.length >= 3, 'Missing native swipe')
  const first = motion[0], last = motion.at(-1)
  assert.equal(first.action, 0, 'Missing down')
  assert.equal(first.downMs, first.eventMs)
  assert.equal(last.action, 1, 'Missing up')
  let previous = first.downMs, received = first.receivedMs
  let maxInputGapMs = 0, maxArrivalGapMs = 0, maxDelayMs = 0, samples = 0
  for (const [i, row] of motion.entries()) {
    if (i && row !== last) assert.equal(row.action, 2, 'Expected a single pointer move')
    assert.equal(row.downMs, first.downMs, 'Mixed gestures')
    assert(Number.isSafeInteger(row.receivedMs) && row.receivedMs >= received)
    maxArrivalGapMs = Math.max(maxArrivalGapMs, row.receivedMs - received)
    received = row.receivedMs
    for (const [time, y] of [...row.history, [row.eventMs, row.y]]) {
      assert(Number.isSafeInteger(time) && time >= first.downMs && time <= row.eventMs)
      assert(Number.isFinite(y))
      // Pointer resampling can repeat a sample from the previous delivery.
      maxInputGapMs = Math.max(maxInputGapMs, time - previous)
      maxDelayMs = Math.max(maxDelayMs, received - time)
      previous = Math.max(previous, time)
      samples++
    }
  }
  const distance = (first.y - last.y) / density
  assert(Math.abs(distance - 151) < 1, 'Different swipe path')
  assert(last.eventMs > first.eventMs)
  return { durationMs: last.eventMs - first.eventMs, arrivalMs: last.receivedMs - first.receivedMs,
    maxInputGapMs, maxArrivalGapMs, maxDelayMs, samples, deliveries: motion.length, distance }
}
