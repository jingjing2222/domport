import assert from 'node:assert/strict'
import { test } from 'node:test'
import { verifyInjection } from './gesture.mjs'
import { verifySender } from './sender.mjs'

const plan = { from: 792, to: 490, requestedMs: 105 }
function press(up = 1123) {
  const sent = [933, 1000, 1030, 1060, 1083, up].map((time, i) => [
    i === 0 ? 0 : i === 5 ? 1 : 2, time,
    plan.from - 302 * Math.min(1, Math.max(0, (time - 1000) / 105))
  ])
  const motion = [{ eventMs: 933, y: 792 }, { eventMs: up, y: 490, receivedMs: 1200 }]
  // The stationary contact includes initial input window synchronization.
  const phases = [[934, 990, 991, 999], [1001, 1002, 1002, 1008],
    [1032, 1034, 1035, 1038], [1060, 1063, 1063, 1068],
    [1083, 1084, 1084, 1091], [up, up + 2, up + 2, -1]]
  return { sent, phases, motion }
}
const check = ({ sent, phases }) => verifySender(sent, phases, plan.requestedMs)

test('swipe sender preserves a 40 ms gap and accounts for synchronization before movement', () => {
  const sample = press()
  assert.equal(verifyInjection(sample.sent, sample.motion, plan).maxGapMs, 40)
  assert.deepEqual(check(sample), {
    maxIssueGapMs: 40, maxPrepareMs: 2, maxInjectionMs: 3, maxRecycleMs: 1, maxOverrunMs: 32
  })
  // A long call may itself use the entire interval. Its return time
  // does not count as an extra delay waiting for the next sample.
  const slow = press()
  slow.phases[4] = [1083, 1122, 1123, 1091]
  assert.equal(check(slow).maxOverrunMs, 22)
  const late = press(1124)
  assert.throws(() => verifyInjection(late.sent, late.motion, plan), /Interrupted swipe/)
  assert.throws(() => check(late), /Interrupted injection/)
})

test('timestamps alone cannot hide an interruption before dispatch', () => {
  const sample = press()
  const early = press()
  early.phases[2] = [1042, 1043, 1044, 1038]
  assert.throws(() => check(early), { code: 'ERR_ASSERTION' })
  sample.phases.at(-1)[0]++
  assert.equal(verifyInjection(sample.sent, sample.motion, plan).maxGapMs, 40)
  assert.throws(() => check(sample), { code: 'ERR_ASSERTION' })
})

test('sender timing rejects missing or inverted phases and an early release deadline', () => {
  for (const mutate of [
    p => { p.pop() },
    p => { p.push(p.at(-1)) },
    p => { p[1].push(0) },
    p => { p.at(-1)[2] = 2 ** 53 },
    p => { p[2] = [1032, 1035, 1034, 1038] },
    p => { p[2] = [1032, 1060, 1061, 1038] },
    p => { p[1][0] = 999 },
    p => { p[2][2] = 1033 },
    p => { p[2][1] = 1031 },
    p => { p[2][1] = 1034.5 },
    p => { p[2][1] = '1034' },
    p => { p[3][2] = 1084 },
    p => { p[0][3] = 998 },
    p => { p[0][2] = 993; p[0][3] = 1001 },
    p => { p[1][3] = 1010 },
    p => { p.at(-1)[3] = 1131 }
  ]) {
    const sample = press()
    mutate(sample.phases)
    assert.throws(() => check(sample), { code: 'ERR_ASSERTION' })
  }
  // A final MOVE can fall less than a period before the requested release.
  const sample = press(1105)
  sample.sent[4][1] = 1102
  sample.phases[4] = [1102, 1103, 1103, 1105]
  sample.sent[3][1] = 1062
  sample.phases[3] = [1062, 1063, 1063, 1070]
  assert.equal(check(sample).maxIssueGapMs, 40)
  sample.phases[4][3] = 1110
  assert.throws(() => check(sample), { code: 'ERR_ASSERTION' })
})
