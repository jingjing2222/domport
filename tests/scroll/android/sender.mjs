import assert from 'node:assert/strict'

// Paired with verifyInjection, which binds MotionEvent time, trajectory and
// both endpoints to the receiving app. A sender can stall after obtaining
// a MotionEvent but before calling injectInputEvent. Check both timelines.
export function verifySender(sent, phases, requestedMs) {
  assert(Array.isArray(phases) && phases.length === sent.length && sent.length >= 4)
  const start = sent[1][1]
  let maxIssueGapMs = 0, maxPrepareMs = 0, maxInjectionMs = 0, maxRecycleMs = 0, maxOverrunMs = 0
  for (const [i, row] of phases.entries()) {
    assert(Array.isArray(row) && row.length === 4 && row.every(Number.isSafeInteger))
    const [issue, returned, done, due] = row
    const time = sent[i][1]
    assert(time <= issue && issue <= returned && returned <= done)
    if (i > 0) {
      const [, , previous, target] = phases[i - 1]
      assert(time >= previous && time >= target)
      maxOverrunMs = Math.max(maxOverrunMs, time - Math.max(previous, target))
    }
    // The first injection can wait for input windows. Only the stationary
    // contact precedes the 105 ms drag. Include the gap to the actual UP.
    if (i > 1) maxIssueGapMs = Math.max(maxIssueGapMs, issue - phases[i - 1][0])
    if (i > 0) {
      maxPrepareMs = Math.max(maxPrepareMs, issue - time)
      maxInjectionMs = Math.max(maxInjectionMs, returned - issue)
      maxRecycleMs = Math.max(maxRecycleMs, done - returned)
    }
    if (i === 0) assert.equal(due, done + 8)
    else if (i === sent.length - 1) assert.equal(due, -1)
    else assert.equal(due, Math.min(time + 8, start + requestedMs))
  }
  assert(maxIssueGapMs <= 40, 'Interrupted injection at input source')
  return { maxIssueGapMs, maxPrepareMs, maxInjectionMs, maxRecycleMs, maxOverrunMs }
}
