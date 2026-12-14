import assert from 'node:assert/strict'

// The two ordinary taps bound an isolated launch. The AVD's zero-duration
// swipe has no intermediate MOVE. Verify that at the window, including history.
export function terminalContacts({originX, originY, density}) {
  assert(Number.isFinite(density) && density > 0)
  const point = (x, y) => [
    Math.round(originX + x * density), Math.round(originY + y * density)
  ]
  return [
    [point(195, 470), point(195, 470)], // clipped box's child
    [point(145, 341), point(145, 271)], // empty contained panel
    [point(145, 103), point(145, 54)],  // touch-action: none
    [point(235, 470), point(291, 470)], // rotated, scaled Y scroller
    [point(205, 470), point(205, 470)]  // border
  ]
}

export function verifyTerminal(trace, ready) {
  for (const key of ['sha', 'digest', 'density', 'originX', 'originY'])
    assert.equal(trace[key], ready[key])
  assert.equal(ready.phase, 'Ready')
  assert.equal(trace.phase, 'Terminal')
  assert.equal(trace.error, '')
  const contacts = terminalContacts(ready)
  assert.equal(trace.contacts.length, contacts.length * 2)
  let previous = 0
  for (const [index, [from, to]] of contacts.entries()) {
    const [down, up] = trace.contacts.slice(index * 2, index * 2 + 2)
    for (const [row, action, point] of [[down, 0, from], [up, 1, to]]) {
      assert.equal(row.action, action)
      assert.equal(row.history, 0)
      assert.equal(row.pointers, 1)
      assert(Number.isInteger(row.pointer) && row.pointer >= 0)
      assert.deepEqual([row.x, row.y], point)
      assert(Number.isSafeInteger(row.time) && row.time >= previous)
      previous = row.time
    }
    assert.equal(down.down, down.time)
    assert.equal(up.down, down.down)
    assert.equal(up.pointer, down.pointer)
  }
  assert.deepEqual(trace.taps, [78, 77], 'A drag ending without a MOVE triggered a native click')
  const drag = trace.events.filter(e => e.view === 80 && e.phase === 'drag')
  assert.equal(drag.length, 1, 'Consume terminal displacement once')
  assert(Math.abs(drag[0].y - 28) < 1 && Math.abs(drag[0].x) < 1, 'Rotate and scale the terminal pan')
  assert(!trace.events.some(e => e.view === 2 && e.phase === 'drag'), 'Contained pan reached outer list')
}
