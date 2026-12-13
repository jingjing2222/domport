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

// The independent sender must account for the actual DOWN and UP received
// by the test window. Intermediate Android events may be coalesced or resampled.
export function verifyInjection(sent, motion, { from, to, requestedMs }) {
  assert(Array.isArray(sent) && sent.length >= 4, 'Missing injected moves')
  const down = motion[0], up = motion.at(-1)
  assert.equal(sent[0][1], down.eventMs, 'Wrong injected down')
  assert.equal(sent.at(-1)[1], up.eventMs, 'Wrong injected up')
  assert.equal(down.y, from)
  assert.equal(up.y, to)
  const start = sent[1][1]
  assert.equal(sent[0][2], from)
  assert.equal(sent[1][2], from, 'Contact moved before the timed swipe')
  let previous = down.eventMs, maxGapMs = 0
  for (const [i, [action, time, y]] of sent.entries()) {
    const last = i === sent.length - 1
    assert.equal(action, i === 0 ? 0 : last ? 1 : 2)
    assert(Number.isSafeInteger(time) && (i === 0 || time > previous))
    const elapsed = Math.max(time - start, 0)
    assert(last ? elapsed >= requestedMs : elapsed < requestedMs)
    const expected = from + (to - from) * Math.min(elapsed / requestedMs, 1)
    assert(Number.isFinite(y) && Math.abs(y - expected) < 0.01, 'Changed swipe trajectory')
    if (i > 1) maxGapMs = Math.max(maxGapMs, time - previous)
    previous = time
  }
  // A longer gap can be interpreted as a stop by Android's VelocityTracker.
  assert(maxGapMs <= 40, 'Interrupted swipe at input source')
  return { injected: sent.length, maxGapMs, contactMs: start - down.eventMs, movementMs: up.eventMs - start }
}
