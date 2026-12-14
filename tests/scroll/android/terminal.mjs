import assert from 'node:assert/strict'

// The two click controls bound an isolated launch. The AVD's zero-duration
// swipe has no intermediate MOVE. Verify that at the window, including history.
export function terminalContacts({ originX, originY, density, slop }) {
  assert(Number.isFinite(originX) && Number.isFinite(originY))
  assert(Number.isFinite(density) && density > 0)
  assert(Number.isInteger(slop) && slop > 0 && slop < 40 * density)
  const point = (x, y) => [
    Math.round(originX + x * density), Math.round(originY + y * density)
  ]
  const [childX, childY] = point(195, 470)
  const [lockedX, lockedY] = point(145, 103)
  return [
    [[childX, childY], [childX - slop, childY]], // still a click
    [point(145, 341), point(145, 271)],          // empty contained panel
    [[lockedX, lockedY], [lockedX + slop + 1, lockedY]], // touch-action: none
    [point(235, 470), point(291, 470)],          // rotated, scaled Y scroller
    [point(205, 470), point(205, 470)]           // border
  ]
}

export function verifyTerminal(trace, ready) {
  assert.match(ready.sha, /^[a-f0-9]{40}$/)
  assert.match(ready.digest, /^[a-f0-9]{64}$/)
  assert.match(ready.session, /^[a-f0-9]{32}$/)
  assert.equal(ready.error, '')
  assert.equal(ready.same, true)
  assert.equal(ready.generation, 1)
  assert.deepEqual(ready.contacts, [])
  assert.deepEqual(ready.taps, [])
  for (const key of ['sha', 'digest', 'session', 'density', 'slop', 'originX', 'originY'])
    assert.equal(trace[key], ready[key])
  assert.equal(ready.phase, 'Ready')
  assert.equal(trace.phase, 'Terminal')
  assert.equal(trace.error, '')
  assert.equal(trace.same, true)
  assert.equal(trace.generation, 1)
  const contacts = terminalContacts(ready)
  assert.equal(trace.contacts.length, contacts.length * 2)
  let previous = -1
  for (const [index, [from, to]] of contacts.entries()) {
    const [down, up] = trace.contacts.slice(index * 2, index * 2 + 2)
    assert(down.time > previous, 'Each gesture needs a fresh DOWN')
    for (const [row, action, point] of [[down, 0, from], [up, 1, to]]) {
      assert.equal(row.action, action)
      assert.equal(row.history, 0)
      assert.equal(row.pointers, 1)
      assert(Number.isInteger(row.pointer) && row.pointer >= 0 && row.pointer <= 31)
      assert.deepEqual([row.x, row.y], point)
      assert(Number.isSafeInteger(row.time) && row.time >= previous)
      previous = row.time
    }
    assert.equal(down.down, down.time)
    assert.equal(up.down, down.down)
    assert.equal(up.pointer, down.pointer)
  }
  assert.deepEqual(trace.taps, [78, 77], 'A drag ending without a MOVE triggered a native click')
  assert.deepEqual(JSON.parse(trace.output), {
    events: ['pointerup', 'pointerup', 'pointercancel', 'pointerup'],
    controls: ['child', 'border'], short: 1, locked: 1, captured: 1, released: 1, rotated: 1
  }, 'Only the rotated viewport owns the drag')
  const drag = trace.events.filter(e => e.phase === 'drag')
  assert.equal(drag.length, 1, 'Consume terminal displacement once')
  assert.equal(drag[0].view, 80, 'Only the transformed viewport may pan')
  assert.equal(drag[0].main, true)
  assert(Number.isFinite(drag[0].y) && Number.isFinite(drag[0].x))
  assert(Math.abs(drag[0].y - 28) < 1 && Math.abs(drag[0].x) < 1, 'Rotate and scale the terminal pan')
  assert(!trace.events.some(e => e.view === 2 && e.phase === 'momentum'), 'Contained pan reached outer list')
}
