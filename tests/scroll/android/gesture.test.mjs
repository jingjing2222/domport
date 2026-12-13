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

import { verifyScrollStops } from './stops.mjs'

const pkg = 'example.scroll'
const host = { density: 2.625, originX: 0, originY: 377 }
function pane(id, bounds, extra = '', name = 'android.widget.ScrollView', app = pkg) {
  return '<node class="' + name + '" resource-id="' + app + ':id/domport_' + id +
    '" package="' + app + '" bounds="' + bounds + '" scrollable="true"' + extra + '/>'
}

const outer = pane(2, '[0,377][788,1453]')
const bordered = pane(75, '[0,1569][263,1663]')
const rotated = pane(80, '[578,1569][788,1663]')
const tree = outer + bordered + rotated

test('scroll accessibility enumerates all exposed panes exactly once and rejects a hidden stop', () => {
  verifyScrollStops(tree, pkg, host)
  verifyScrollStops(pane(5, '[0,0][20,20]', '', undefined, 'another.app') + tree, pkg, host)
  for (const xml of [outer, outer + rotated, bordered + rotated, tree + outer,
    tree + pane(5, '[0,377][788,1453]', '', 'android.view.View'),
    tree + pane(9, '[0,377][788,1453]'), outer + rotated + bordered,
    tree.replace('domport_75', 'domport_5'), tree.replace('scrollable="true"', 'scrollable="false"'),
    tree.replace('class="android.widget.ScrollView"', 'class="android.view.View"'),
    tree.replace('domport_80"', 'domport_80" resource-id="other"')]) {
    assert.throws(() => verifyScrollStops(xml, pkg, host), assert.AssertionError)
  }
})

test('scroll accessibility checks all screen edges after rotation, borders and insets', () => {
  verifyScrollStops(tree.replace('[578,1569]', '[577,1568]'), pkg, host)
  for (const xml of [tree.replace('0,377', '0,375'), tree.replace('1453', '1455'),
    tree.replace('263,1663', '258,1663'), tree.replace('578,1569', '683,1569'),
    tree.replace('788,1663', '788,1779'), tree.replace('788,1663', '788.5,1663')]) {
    assert.throws(() => verifyScrollStops(xml, pkg, host), assert.AssertionError)
  }
  assert.throws(() => verifyScrollStops(tree, pkg, { ...host, density: 1 }), assert.AssertionError)
  assert.throws(() => verifyScrollStops(tree, pkg, { ...host, originY: 0 }), assert.AssertionError)
})
