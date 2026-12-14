import assert from 'node:assert/strict'
import test from 'node:test'
import { terminalContacts, verifyTerminal } from './terminal.mjs'

// Recorded Pixel 9 coordinates in window pixels. Keep the oracle independent
// of the two conversion paths used by the sender and receiver.
const points = [
  [[512, 1611], [491, 1611]], [[381, 1272], [381, 1088]],
  [[381, 647], [403, 647]], [[617, 1611], [764, 1611]],
  [[538, 1611], [538, 1611]]
]

function launch() {
  const ready = {
    sha: 'a'.repeat(40), digest: 'b'.repeat(64), session: 'c'.repeat(32),
    density: 2.625, slop: 21, originX: 0, originY: 377, phase: 'Ready',
    generation: 1, same: true, contacts: [], taps: [], error: ''
  }
  const output = {
    events: ['pointerup', 'pointerup', 'pointercancel', 'pointerup'],
    controls: ['child', 'border'], short: 1, locked: 1, captured: 1, released: 1, rotated: 1
  }
  const contacts = points.flatMap((pair, i) => pair.map(([x, y], action) => ({
    action, x, y, history: 0, pointers: 1, pointer: 0,
    down: 100 + 30 * i, time: 100 + 30 * i + (i < 4 ? action * 5 : 0)
  })))
  const trace = {
    ...ready, phase: 'Terminal', contacts, taps: [78, 77], output: JSON.stringify(output),
    events: [{ phase: 'drag', view: 80, x: 0, y: 28.190475, main: true }]
  }
  return { trace, ready, output }
}

function reject(...edits) {
  for (const edit of edits) {
    const { trace, ready, output } = launch()
    edit(trace, ready, output)
    trace.output = JSON.stringify(output)
    assert.throws(() => verifyTerminal(trace, ready), assert.AssertionError, String(edit))
  }
}

test('drives the two sides of native slop in physical window coordinates', () => {
  const { trace, ready } = launch()
  assert.deepEqual(terminalContacts(ready), points)
  assert.deepEqual(terminalContacts({ ...ready, originX: 9, slop: 19 })[2], [[390, 647], [410, 647]])
  verifyTerminal(trace, ready)
})

test('binds the empty launch and terminal record to one mounted instance', () => {
  reject(t => t.session = 'd'.repeat(32), t => t.sha = '1'.repeat(40),
    t => t.digest = '2'.repeat(64), t => t.originY++, t => t.slop--,
    t => t.generation++, t => t.same = false, t => t.error = 'stale',
    t => t.phase = 'Ready', (t, r) => r.contacts.push(t.contacts[0]),
    (t, r) => r.taps.push(78), (t, r) => r.phase = 'Terminal',
    (t, r) => t.session = r.session = '', (t, r) => t.digest = r.digest = 'b',
    (t, r) => t.sha = r.sha = 'bad', (t, r) => r.generation++,
    (t, r) => r.same = false, (t, r) => r.error = 'stale')
})

test('requires five exact single-pointer contacts without coalesced motion or clock reuse', () => {
  reject(t => t.contacts.push(...t.contacts.slice(-2)),
    t => t.contacts[1].history++, t => t.contacts[5].pointers++,
    t => t.contacts[3].action = 2, t => t.contacts[4].x--, t => t.contacts[5].y++,
    t => t.contacts[1].pointer++, t => t.contacts[0].pointer = t.contacts[1].pointer = -1,
    t => t.contacts[0].pointer = t.contacts[1].pointer = 32,
    t => t.contacts[0].pointer = t.contacts[1].pointer = 1.5,
    t => t.contacts[1].down++, t => t.contacts[0].down = t.contacts[1].down = 99,
    t => t.contacts[3].time = 129, t => t.contacts[3].time += 0.5,
    t => t.contacts[1].time = t.contacts[2].time)
})

test('preserves native taps and the exact JS capture and cancellation sequence', () => {
  reject(t => t.taps.splice(1, 0, 9), t => t.taps.shift(),
    (t, r, o) => o.events[2] = 'pointerup', (t, r, o) => o.events[1] = 'pointercancel',
    (t, r, o) => o.events.unshift('pointermove'), (t, r, o) => o.released = 0,
    (t, r, o) => o.captured = 0, (t, r, o) => o.controls.reverse())
})

test('spends the release delta exactly once on the transformed main-thread viewport', () => {
  reject(t => t.events.pop(), t => t.events.push({ ...t.events[0] }),
    t => t.events.push({ ...t.events[0], view: 5 }), t => t.events[0].main = false,
    t => t.events[0].view = 2, t => t.events[0].x = 1, t => t.events[0].y = 29,
    t => t.events[0].y = '28', t => t.events[0].x = null,
    t => t.events.push({ ...t.events[0], phase: 'momentum', view: 2 }))
})
