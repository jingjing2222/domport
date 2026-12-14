import assert from 'node:assert/strict'
import { runners } from '../../../harness/evidence.mjs'
import { sha256 } from './assets.mjs'
import { verifyGboardEvents, verifyGboardSteps } from './gboard.mjs'

const changes = rows => rows.filter((value, index) => value !== (rows[index - 1] ?? 0))
const one = rows => { assert.equal(rows.length, 1); return rows[0].data }
const by = (rows, name) => rows.filter(r => r.name === name)
const target = (rows, key) => rows.filter(r => r.data.target === key)
const order = ['plain', 'react', 'scroll', 'feedback', 'reader']
const decimal = value => typeof value === 'string' && /^[1-9][0-9]*$/.test(value)

// The iOS 26.5 Korean two-set keyboard commits replacements in UITextField
// without exposing a marked range. This distinct diagnostic must match that
// native path exactly. The marked-text exercise remains independently required.
export function verifyReplacementEvents(events) {
  const expected = [['focus', 1, 0, 0, 0, '', false, false]]
  const carets = [0, 1, 1, 1, 2]
  for (let i = 0; i < 4; i++) {
    expected.push(['beforeinput', 1, i, carets[i], carets[i], 'insertText', false, true])
    expected.push(['input', 1, i + 1, carets[i+1], carets[i+1], 'insertText', false, true])
  }
  assert.deepEqual(events.slice(0, expected.length), expected, 'Native keyboard replacement sequence')
  assert(events.every(([name, , , , , , active]) => !name.startsWith('composition') && active === false),
    'A keyboard replacement must not report marked text')
}

export function verifyAndroidFocus(rows) {
  const ready = by(rows, 'editor-ready')
  assert.deepEqual(ready.map(r => [r.phase, r.data.target]),
    [['plain', 'baseline'], ['plain', 'document'], ['react', 'document']])
  for (const [i, start] of ready.entries()) {
    const { data } = start
    assert.equal(data.focused, true)
    assert.equal(data.served, true)
    assert(Number.isSafeInteger(data.waitMs) && data.waitMs >= 0)
    assert.equal(data.value, 0)
    assert.deepEqual(data.marked, [-1, -1])
    assert.deepEqual(data.selection, [0, 0])
    const typed = rows.filter(row => row.name === 'keyboard' && row.phase === start.phase &&
      row.data.target === data.target)
    assert(typed.length > 0 && rows.indexOf(start) < rows.indexOf(typed[0]))
    if (ready[i + 1]) assert(rows.indexOf(typed.at(-1)) < rows.indexOf(ready[i + 1]))
  }
}

export function verifyAndroidHandoffs(rows) {
  const moves = by(rows, 'editor-handoff')
  assert.deepEqual(moves.map(r => r.phase), ['plain', 'react'])
  for (const move of moves) {
    const all = rows.filter(r => r.phase === move.phase)
    const index = all.indexOf(move)
    const prior = all.slice(0, index)
    const step = prior.findLast(r => r.name === 'mutation')
    assert(step?.data.target === 'document' && step.data.step === 6)
    const sent = prior.findLast(r => r.name === 'edit' && r.data.operation === 'submitted')
    assert(sent && Number.isSafeInteger(sent.data.sequence) && sent.data.sequence > 0)
    const applied = prior.findLast(r => r.name === 'edit' && r.data.operation === 'applied' &&
      r.data.sequence === sent.data.sequence && r.data.view === sent.data.view)
    assert(applied && prior.indexOf(sent) < prior.indexOf(applied) && prior.indexOf(applied) < prior.indexOf(step))
    const plan = prior.findLast(r => r.name === 'editor-plan')
    assert(plan && plan.generation === move.generation && Number.isSafeInteger(plan.data.revision) &&
      plan.data.revision > 0 && Number.isSafeInteger(plan.data.sequence) && plan.data.sequence > 0)
    assert.deepEqual(move.data, { accepted: true, revision: plan.data.revision,
      sequence: plan.data.sequence, edit: sent.data.sequence })
    assert.equal(by(all, 'script').length, 1)
    const end = all.findIndex(r => r.name === 'script')
    assert(index < end)
    const field = move.phase === 'plain' ? 2 : 3
    assert.equal(sent.data.view, field)
    const tail = all.slice(prior.indexOf(step) + 1, end)
    assert(!tail.some(r => r.name === 'edit' && r.data.operation === 'submitted'))
    const actions = by(tail, 'editor-action')
    assert.equal(actions.length, 1)
    const action = actions[0]
    const current = all.slice(0, all.indexOf(action)).findLast(r => r.name === 'editor-plan')
    assert(action.generation === move.generation && current?.generation === move.generation)
    assert(Number.isSafeInteger(current.data.sequence) && current.data.sequence >= plan.data.sequence)
    assert.equal(current.data.revision, plan.data.revision)
    assert.deepEqual(action.data, { action: 2, view: field + 1,
      revision: current.data.revision, sequence: current.data.sequence })
  }
}

function verifyEditors(rows, mode) {
  const softwareKeys = mode === 'simulator-keyboard'
  const baseline = target(by(rows, 'mutation'), 'baseline').map(row => row.data)
  const native = target(by(rows, 'keyboard'), 'baseline').map(row => row.data)
  assert.deepEqual(changes(native.map(s => s.value)), [1, 2, 3, 4], 'Native Hangul sequence')
  if (!softwareKeys) assert(native.some(s => s.marked[0] >= 0 && s.marked[1] > s.marked[0]))
  assert.deepEqual(baseline.map(s => s.step), [0, 1, 2, 3, 4, 5, 6])
  assert.deepEqual(baseline.map(s => s.value), [4, 4, 4, 2, 6, 6, 8])
  assert.deepEqual(baseline[2].selection, [1, 1])
  assert.deepEqual(baseline[3].selection, [0, 0])
  assert.deepEqual(baseline[6].selection, [4, 4])
  for (const phase of ['plain', 'react']) {
    const all = rows.filter(row => row.phase === phase)
    const typed = target(by(all, 'keyboard'), 'document').map(r => r.data)
    assert.deepEqual(changes(typed.map(s => s.value)), changes(native.map(s => s.value)))
    if (!softwareKeys) assert(typed.some(s => s.marked[0] >= 0 && s.marked[1] > s.marked[0]))
    const edited = target(by(all, 'mutation'), 'document').map(row => row.data)
    assert.deepEqual(edited, baseline.map(s => ({ ...s, target: 'document' })))
    const nativeEdits = by(all, 'edit').map(row => row.data)
    assert(nativeEdits.some(e => e.operation === 'stale' && e.sequence > 0))
    const sent = nativeEdits.filter(e => e.operation === 'submitted')
    assert(sent.length >= 8 && sent.every((e, i) => !i || e.sequence > sent[i - 1].sequence))
    const script = one(by(all, 'script'))
    assert(script.same && script.other)
    const { events, changes: controlled, framework, renders, lag, value } = script.result
    assert.equal(value, 8)
    assert(lag >= 125)
    assert.deepEqual(events.filter(row => row[0] === 'focus').map(row => row[1]), [1, 2])
    const first = events.filter(e => e[1] === 1)
    const inputs = first.filter(e => e[0] === 'input')
    assert.deepEqual(inputs.map(e => e[2]), [1, 2, 3, 4, 2, 6, 7, 8])
    assert.deepEqual(first.filter(e => e[0] === 'beforeinput').map(e => e[2]), [0, 1, 2, 3, 4, 2, 6, 7])
    assert.equal(inputs[4][5], 'deleteContentBackward')
    assert.equal(inputs[5][5], 'insertFromPaste')
    let composing = false
    let updates = 0
    for (const [index, event] of first.entries()) {
      const [name, , , , , type, active, trusted] = event
      if (name === 'compositionstart') { assert(!composing); composing = true }
      if (name === 'compositionupdate') { assert(composing); updates++ }
      if (name === 'compositionend') { assert(composing); composing = false }
      if (name === 'input') {
        const before = first[index - 1]
        assert(trusted && before[7] && before[0] === 'beforeinput' && before[5] === type)
        assert(!active || composing)
      }
    }
    if (mode === 'android-keyboard') verifyGboardEvents(first)
    if (softwareKeys) verifyReplacementEvents(first)
    else assert(!composing && updates > 0)
    assert.equal(framework, phase === 'react' ? '19.3.1' : '')
    if (phase === 'react') {
      assert.deepEqual(controlled, inputs.map(e => e[2]))
      assert(renders > 1)
    }
  }
}

function duringTurn(busy) {
  const start = BigInt(busy.time)
  return time => BigInt(time) > start && BigInt(time) < start + BigInt(busy.duration)
}

// A callback samples the live ScrollView. Android may supply the same frame
// time again after a new native position was published. A worker receipt
// can lag that publication and cannot explain a change by itself.
function verifyRedispatch(previous, current, last) {
  assert(last && last.phase === 'scroll' && last.main === true &&
    last.surface === previous.surface && last.generation === previous.generation &&
    last.surface === current.surface && last.generation === current.generation,
  'Missing native position in the same scroll session')
  const e = last.data
  assert(e.view === 2 && ['drag', 'momentum'].includes(e.operation) &&
    e.duration === '0' && e.y === current.data.y, 'Invalid repeated position')
  assert(decimal(e.time) && BigInt(previous.ns) < BigInt(e.time) &&
    BigInt(e.time) <= BigInt(last.ns) && BigInt(last.ns) < BigInt(current.ns),
  'Native movement must occur between callbacks')
}

// Keep all callbacks but count only the first observation of each vsync.
// A changed repeat is diagnostic only, wholly outside the protected turn.
export function verifyAndroidFrames(rows, busy) {
  const during = duringTurn(busy)
  const moving = []
  let previous, last, changed, callbacks = 0
  for (const [i, row] of rows.entries()) {
    if (row.name === 'frame') assert.equal(rows[i - 1]?.name, 'choreographer')
    if (row.name === 'scroll' && row.data?.view === 2 &&
      !['processed', 'processedEnd'].includes(row.data.operation)) last = row
    if (row.name !== 'choreographer') continue
    assert.equal(row.phase, 'scroll')
    const { vsyncNs, y } = row.data
    assert(decimal(vsyncNs) && BigInt(vsyncNs) <= BigInt(row.ns))
    assert(!previous || BigInt(vsyncNs) >= BigInt(previous.vsyncNs))
    assert(Number.isFinite(y))
    const repeated = vsyncNs === previous?.vsyncNs
    if (!repeated) changed = false
    if (repeated && y !== previous.y) {
      verifyRedispatch(previous, row, last)
      changed = true
    }
    const frame = rows[i + 1]
    if (previous?.y === y) {
      assert.notEqual(frame?.name, 'frame', 'Repeated stationary frame')
    } else {
      assert.equal(frame?.name, 'frame', 'Missing changed position')
      assert.equal(frame.data.y, y, 'Frame does not match native scroll position')
      assert.equal(frame.phase, 'scroll')
      assert(BigInt(frame.ns) >= BigInt(row.ns), 'Frame precedes callback')
      if (previous && !repeated && during(row.ns) && during(frame.ns)) moving.push(frame)
    }
    const ns = frame?.name === 'frame' ? frame.ns : row.ns
    if (changed) {
      assert(BigInt(ns) < BigInt(busy.time) ||
        BigInt(vsyncNs) > BigInt(busy.time) + BigInt(busy.duration),
      'Changed repeat overlaps the busy turn')
    }
    if (!repeated && during(row.ns)) callbacks++
    previous = { vsyncNs, y, ns, surface: row.surface, generation: row.generation }
    last = undefined
  }
  assert(previous, 'No callbacks from Android Choreographer')
  return { callbacks, moving }
}

// Native positions may coalesce before the serial document thread runs.
// Only the consumed positions need a reply, but every end must be delivered.
// The row clock records the callback on the UI thread, not the start of work.
export function verifyScrollTurns(rows, platform) {
  const limit = (1n << (platform === 'ios' ? 64n : 63n)) - 1n
  const ns = text => {
    assert(typeof text === 'string' && /^(?:0|[1-9][0-9]{0,19})$/.test(text), 'Invalid scroll clock')
    const value = BigInt(text)
    assert(value <= limit, 'Scroll clock out of range')
    return value
  }
  const origins = new Map(), ends = new Set()
  let published = 0, consumed = 0, free = 0n, lastInput = 0n, busy
  for (const row of rows) {
    assert.equal(row.phase, 'scroll')
    const e = row.data
    const time = ns(e.time), duration = ns(e.duration)
    assert(time + duration <= ns(row.ns), 'Scroll observed before completion')
    assert(Number.isSafeInteger(e.view) && e.view > 0 && Number.isFinite(e.y))
    if (e.operation === 'plan') continue
    if (['drag', 'momentum', 'script', 'end'].includes(e.operation)) {
      assert.equal(e.sequence, ++published, 'Unexpected native position sequence')
      assert.equal(duration, 0n, 'Native position claims worker time')
      assert(time >= lastInput, 'Native position clock moved backwards')
      lastInput = time
      origins.set(e.sequence, e)
      if (e.operation === 'end') ends.add(e.sequence)
      continue
    }
    assert(['processed', 'processedEnd'].includes(e.operation), 'Unknown scroll operation')
    const input = origins.get(e.sequence)
    assert(input, 'No native input for document turn')
    assert.equal(input.view, e.view, 'Scroll target changed')
    assert.equal(input.y, e.y, 'Scroll offset changed')
    assert.equal(input.operation === 'end', e.operation === 'processedEnd', 'Unexpected scroll end')
    assert(e.sequence > consumed, 'Scroll turn repeated or reordered')
    assert(ns(input.time) <= time, 'Scroll handled before publication')
    assert(time >= free, 'Document turns overlap')
    consumed = e.sequence
    free = time + duration
    if (e.operation === 'processedEnd') {
      ends.delete(e.sequence)
    } else if (!busy && e.view === 2 && (e.y > 170 || duration >= 200000000n)) {
      // The fixture blocks on the first outer scroll event beyond 170.
      // A later stall must not substitute for a missing trigger.
      assert(input.operation === 'momentum' && e.y > 170 && duration >= 200000000n,
        'Long turn must start at the first outer inertial crossing')
      busy = e
    }
  }
  assert.equal(ends.size, 0, 'Missing scroll end receipt')
  assert(busy, 'No long outer scroll turn')
  return busy
}

export function verifyScroll(rows, android, platform) {
  const { stats, taps, count, same } = one(by(rows, 'scrolled'))
  assert(same && count >= 71)
  assert.deepEqual(taps, [6, 6, 7])
  for (const key of ['down', 'capture', 'released', 'clicks', 'output']) assert.equal(stats[key], 1, key)
  assert(stats.moved >= 1 && stats.focus)
  assert.deepEqual(stats.nestedFocus, [false, true])
  assert.equal(stats.contacts.length, 2)
  for (const [client, offset, y] of stats.contacts) {
    assert(y > 40 && Math.abs(offset - y - client + 120) < 2)
  }
  assert.equal(stats.cancelled, 2)
  assert.equal(stats.touchCancelled, 2)
  assert.equal(stats.beforeOuter, 0)
  assert(Math.abs(stats.afterScript - 37) < 1)
  assert(stats.innerMax > 40 && stats.stickyError < 1)
  const [x, y, localX, localY] = stats.hit
  assert(localX >= 0 && localX < 96 && localY >= 0 && localY < 48)
  assert(Math.abs(x - (60 + 1.5 * localX)) < 2 && Math.abs(y - (240 + 1.5 * localY)) < 2)
  assert(stats.blockedMs >= 200 && stats.finalPosition > 170)
  const frames = by(rows, 'frame')
  assert(frames.every(({ data: r }) => r.same && r.count === count && Math.abs(r.sticky) < 1))
  const samples = by(rows, 'scroll')
  const busy = verifyScrollTurns(samples, platform)
  const scroll = samples.map(r => r.data)
  const during = duringTurn(busy)
  const { callbacks, moving } = android ? verifyAndroidFrames(rows, busy) :
    { callbacks: 'unmeasured', moving: frames.filter(r => during(r.ns)) }
  assert(moving.length >= 3 && moving.at(-1).data.y - moving[0].data.y > 5,
    `Busy interval ${busy.duration}ns had ${moving.length} moving frames and ${callbacks} distinct UI refreshes`)
  assert(moving.every((r, i) => r.phase === 'scroll' && Number.isFinite(r.data.y) &&
    (!i || (BigInt(r.ns) > BigInt(moving[i - 1].ns) && r.data.y !== moving[i - 1].data.y))),
  'Repeated or invalid moving frame')
  const momentum = scroll.filter(r => r.view === 2 && r.operation === 'momentum' && during(r.time))
  assert(momentum.length >= 3 && momentum.every((r, i) => !i || BigInt(r.time) > BigInt(momentum[i - 1].time)),
    'Not enough distinct native updates during the document turn')
  assert(scroll.some(r => r.view === 5 && r.operation === 'script' && Math.abs(r.y - 37) < 1))
  const end = scroll.find(r => r.view === 2 && r.operation === 'end')
  const done = scroll.find(r => r.view === 2 && r.operation === 'processedEnd')
  assert(end && end.sequence === done?.sequence && Math.abs(end.y - stats.finalPosition) < 1)
}

// The fixed reader document can acquire a scroll owner when the IME
// resizes the host. Its native content plane, not its CSS bounding box
// or the number of semantic nodes, determines whether that owner is due.
function androidReaderNodes(state, installed, previousSequence) {
  const v = state.viewport
  assert(v && installed?.phase === 'reader')
  assert(Number.isSafeInteger(v.sequence) && v.sequence > previousSequence)
  assert.equal(installed.data.sequence, v.sequence)
  assert.equal(installed.data.revision, state.revision)
  assert(Array.isArray(v.screen) && v.screen.length === 4 && v.screen.every(Number.isSafeInteger))
  assert.deepEqual(v.client, v.screen.slice(2))
  assert(v.client.every(n => n > 0))
  assert(Array.isArray(v.content) && v.content.length === 2 &&
    v.content.every((n, i) => Number.isSafeInteger(n) && n >= v.client[i]))
  const overflow = v.content.some((n, i) => n > v.client[i])
  const nodes = state.nodes.slice(overflow ? 1 : 0)
  assert.deepEqual(nodes.map(n => n.id), [2, 4, 5, 7, 8, 9, 10, 11, 24])
  if (overflow) {
    const { frame, ...root } = state.nodes[0]
    assert(frame.every(Number.isSafeInteger))
    assert.deepEqual(frame.slice(0, 3), [v.screen[0], v.screen[1], nodes[0].frame[2]])
    assert.deepEqual(root, {
      id: 1, role: 'scroll', name: null, blank: true, scrollable: true, forward: true, backward: true,
      disabled: false, checked: false, selected: false, value7: false, value3: false
    })
  }
  return nodes
}

// A discarded pre-draw is an observation too. It must have a real
// size mismatch and the next hierarchy must use a newer installation.
function verifyReaderResizes(rows) {
  let installed
  let stage = 0
  let sequence = 0
  let resizing = false
  for (const row of rows) {
    if (row.name === 'access' && row.data.operation === 'installed') installed = row
    if (row.name === 'hierarchy') {
      if (resizing) assert(row.data.viewport?.sequence > sequence)
      resizing = false
      sequence = row.data.viewport?.sequence
      stage++
    }
    if (row.name !== 'reader-resize') continue
    const { viewport: sample, revision } = row.data
    assert(stage < 3 && row.data.stage === stage && row.phase === 'reader' && installed?.phase === 'reader')
    assert(Number.isSafeInteger(revision) && revision > 0 && installed.data.revision === revision)
    assert(sample && Number.isSafeInteger(sample.sequence) && sample.sequence > sequence && installed.data.sequence === sample.sequence)
    assert(Array.isArray(sample.screen) && sample.screen.length === 4 && sample.screen.every(Number.isSafeInteger))
    assert(sample.screen[2] > 0 && sample.screen[3] > 0)
    assert(Array.isArray(sample.client) && sample.client.length === 2 && sample.client.every(n => Number.isSafeInteger(n) && n > 0))
    assert(Array.isArray(sample.content) && sample.content.length === 2 &&
      sample.content.every((n, i) => Number.isSafeInteger(n) && n >= sample.client[i]))
    assert(sample.client[0] !== sample.screen[2] || sample.client[1] !== sample.screen[3])
    resizing = true
    sequence = sample.sequence
  }
}

export function verifyReader(rows, platform, human) {
  if (platform === 'android') verifyReaderResizes(rows)
  const hierarchies = by(rows, 'hierarchy')
  const history = hierarchies.map(r => r.data)
  assert(hierarchies.every(r => r.phase === 'reader'))
  assert.deepEqual(history.map(s => s.stage), [0, 1, 2])
  const names = ['Reader list', 'Your name', 'Save reader', 'Unavailable', 'Reminders',
    'Number of copies', 'Privacy', 'Waiting', '안녕 World שלום']
  const roles = ['heading', 'editor', 'button', 'button', 'checkbox', 'slider', 'link', 'text', 'text']
  let sequence = 0
  for (const [index, state] of history.entries()) {
    assert(Number.isSafeInteger(state.revision) && state.revision > 0)
    if (human) assert.equal(state.screenReader, true)
    assert(Array.isArray(state.nodes) && state.nodes.every(n => Array.isArray(n?.frame) &&
      n.frame.length === 4 && n.frame.every(Number.isFinite) && n.frame[2] > 0 && n.frame[3] > 0))
    let nodes = state.nodes
    if (platform === 'android') {
      const installed = rows.slice(0, rows.indexOf(hierarchies[index])).findLast(
        r => r.name === 'access' && r.data.operation === 'installed')
      nodes = androidReaderNodes(state, installed, sequence)
      sequence = state.viewport.sequence
    }
    if (index) {
      names[2] = 'Save again'
      names[7] = index === 1 ? 'Saved 7' : 'Updated 2 7'
      assert(state.revision > history[index - 1].revision)
      assert.equal(state.focused, 5)
      assert.equal(nodes[1].value7, true)
    }
    assert.equal(state.same, true)
    assert.equal(state.hasView, !index)
    assert.deepEqual(nodes.map(n => n.name), names)
    assert.deepEqual(nodes.map(n => n.role), roles)
    assert.equal(nodes[2].selected, Boolean(index))
    assert.equal(nodes[3].disabled, true)
    assert.equal(nodes[5].value3, true)
    assert.equal(nodes[4].checked, Boolean(index))
  }
  const actions = by(rows, 'access').filter(r => r.data.operation === 'action')
  assert(actions.every(r => r.phase === 'reader'))
  const positions = (node, action) => actions.filter(r => r.data.node === node && r.data.action === action)
    .map(r => rows.indexOf(r))
  const [initial, saved, updated] = hierarchies.map(r => rows.indexOf(r))
  const saves = positions(5, 1)
  assert.equal(saves.length, 2)
  const [first, second] = saves
  assert(positions(4, 2).some(edit => initial < edit && edit < first))
  assert(first < saved && saved < second && second < updated)
  if (human) {
    assert(actions.every(r => r.data.screenReader === true))
    const confirmations = by(rows, 'confirmed')
    assert.deepEqual(one(confirmations), { service: platform === 'ios' ? 'VoiceOver' : 'TalkBack', enabled: true })
    assert(confirmations[0].phase === 'reader' && rows.indexOf(confirmations[0]) > updated)
  }
}

export function verifyHaptics(rows, platform, human) {
  const calls = by(rows, 'haptic')
  assert.equal(calls.length, 2)
  const results = by(rows, 'haptic-result')
  const { statuses } = one(results)
  assert([...calls, ...results].every(r => r.phase === 'feedback'))
  assert(rows.indexOf(calls[1]) < rows.indexOf(results[0]))
  // Only selection feedback is registered. Both platform probes must be unavailable.
  assert(Array.isArray(statuses))
  assert.deepEqual(statuses.slice(2), ['unavailable', 'unavailable'])
  for (const [i, { data: call }] of calls.entries()) {
    assert.equal(call.invoked, true)
    assert(decimal(call.observedNs))
    if (i) assert(BigInt(call.observedNs) >= BigInt(calls[i - 1].data.observedNs))
    assert(BigInt(call.observedNs) <= BigInt(calls[i].ns))
    if (platform === 'ios') {
      assert.equal(call.api, 'UISelectionFeedbackGenerator.selectionChanged')
      assert.equal(call.returned, null)
      assert.equal(statuses[i], 'ok')
      assert(decimal(call.request))
    } else {
      assert.equal(call.api, 'View.performHapticFeedback')
      assert.equal(typeof call.returned, 'boolean')
      assert.equal(call.outcome, statuses[i])
      assert.equal(statuses[i], call.returned ? 'ok' : 'failed')
    }
  }
  if (platform === 'ios') assert.notEqual(calls[0].data.request, calls[1].data.request)
  if (!human) return
  const perceptions = by(rows, 'perceived')
  assert.equal(typeof one(perceptions).felt, 'boolean')
  assert(perceptions[0].phase === 'feedback' && rows.indexOf(perceptions[0]) > rows.indexOf(results[0]))
  assert(BigInt(perceptions[0].ns) > BigInt(calls[1].ns))
}

export function verifyKeyboard(rows) {
  const confirmations = by(rows, 'software-keyboard')
  assert.deepEqual(confirmations.map(({ phase, data }) => [phase, data.target, data.language, data.value]), [
    ['plain', 'baseline', 'ko', 4], ['plain', 'document', 'ko', 4], ['react', 'document', 'ko', 4]
  ], 'Korean keyboard must complete the reference, plain and controlled fields')
  let start = 0
  for (const step of confirmations) {
    const end = rows.indexOf(step, start)
    const typed = target(by(rows.slice(start, end), 'keyboard'), step.data.target)
    assert(typed.every(row => row.phase === step.phase))
    for (const {data} of typed) {
      assert.deepEqual(data.marked, [-1, -1], 'Unexpected marked range from Korean software keys')
      const caret = [0, 1, 1, 1, 2][data.value]
      assert.deepEqual(data.selection, [caret, caret], 'Korean software keyboard caret')
    }
    assert.deepEqual(changes(typed.map(r => r.data.value)), [1, 2, 3, 4], 'Keyboard composition order')
    start = end + 1
  }
}

export function verifySimulator(driver, plan, bytes) {
  const { device, names } = driver.suite
  const pin = runners.ios.simulator
  assert(['simulator-auto', 'simulator-keyboard'].includes(plan.mode))
  assert.equal(driver.platform, 'ios')
  assert.equal(driver.stage, 'w13')
  for (const key of ['sha', 'nonce', 'digest']) assert.equal(driver[key], plan[key], key)
  assert.equal(driver.trace, sha256(bytes), 'Simulator capture changed')
  assert.match(driver.binary, /^[a-f0-9]{64}$/)
  assert.equal(device.platform, 'iOS Simulator')
  assert.equal(device.architecture, 'arm64')
  assert.equal(device.osVersion, pin.os)
  assert.equal(device.osBuildNumber, pin.build)
  assert.equal(device.modelName, pin.model)
  if (plan.mode === 'simulator-keyboard') assert.deepEqual(names, ['testSimulatorKeyboard()'])
  else assert.deepEqual(names, ['testSimulatorInteraction()'])
}

export function verifySimulatorCapture(raw) {
  assert.equal(raw.simulated, true, 'Expected an iOS simulator')
  const build = runners.ios.simulator.build
  // ProcessInfo localizes the labels. Match the complete trailing build
  // token, independently of the language and XCUITest result metadata.
  assert(typeof raw.build === 'string' && raw.build.endsWith(' ' + build + ')'), 'Unexpected simulator build')
}

export function verify(raw, plan, platform) {
  for (const key of ['appId', 'sha', 'mode', 'nonce', 'digest']) assert.equal(raw[key], plan[key], key)
  assert.equal(plan.digest, sha256(JSON.stringify(plan.scripts)))
  const android = raw.mode === 'handset-auto' || raw.mode === 'android-auto'
  const simulator = raw.mode === 'simulator-auto' || raw.mode === 'simulator-keyboard'
  const keyboard = raw.mode === 'android-keyboard'
  const automated = android || simulator
  assert(['physical','rehearsal'].includes(raw.mode) || ((android || keyboard) && platform === 'android') ||
    (simulator && platform === 'ios'))
  const human = raw.mode === 'physical'
  assert.equal(raw.reason, human ? 'complete' : keyboard ? 'keyboard' : (automated ? 'automated' : 'rehearsal'))
  const { rows } = raw
  if (!human) {
    assert(!rows.some(row => ['execution-complete', 'confirmed', 'perceived'].includes(row.name)),
      'Automated captures cannot include operator confirmation')
  }
  if (simulator) {
    verifySimulatorCapture(raw)
    assert.equal(by(rows, 'generated-gesture').length, 0)
  }
  if (android) {
    const pin = runners.android
    assert.equal(raw.build, raw.mode === 'android-auto' ? pin.avdImages[0].fingerprint : pin.physical.fingerprint)
    if (raw.mode === 'handset-auto') assert.equal(raw.model, pin.physical.model)
  }
  if (keyboard) {
    assert.equal(raw.build, runners.android.avdImages[0].fingerprint)
    assert.equal(raw.model, 'sdk_gphone64_arm64')
    assert.equal(by(rows, 'generated-gesture').length, 0)
    verifyGboardSteps(rows)
  } else assert.equal(by(rows, 'ime-step').length, 0)
  if (raw.mode === 'simulator-keyboard') verifyKeyboard(rows)
  else assert.equal(by(rows, 'software-keyboard').length, 0)
  if (automated) {
    assert.deepEqual([...new Set(rows.map(row => row.phase))], order, 'Missing automated interaction phase')
  }
  if (android) {
    const gestures = by(rows, 'generated-gesture').map(({phase, data}) => {
      assert.equal(phase, 'scroll')
      assert(Number.isSafeInteger(data.maxDelayMs) && data.maxDelayMs >= 0)
      const { x, from, to, duration, samples } = data
      return [x, from, to, duration, samples]
    })
    assert.deepEqual(gestures, [[145, 103, 54, 170, 18], [145, 214, 135, 130, 14],
      [85, 170, 170, 48, 5], [85, 170, 170, 48, 5], [120, 264, 264, 48, 5], [145, 396, 245, 105, 11]])
  }
  assert.equal(rows[0].name, 'execution-start')
  assert.equal(one(by(rows, 'execution-start')).mode, raw.mode)
  for (const [i, row] of rows.entries()) {
    assert(row.main && decimal(row.surface) && decimal(row.generation) && decimal(row.ns))
    assert.equal(row.surface, '71')
    assert.equal(order.indexOf(row.phase) + 1, Number(row.generation), row.name)
    if (i) {
      assert(BigInt(row.ns) >= BigInt(rows[i - 1].ns))
      assert(Number(row.generation) >= Number(rows[i - 1].generation))
    }
  }
  if (platform === 'android' && !human) verifyAndroidFocus(rows)
  else assert.equal(by(rows, 'editor-ready').length, 0)
  if (platform === 'android') verifyAndroidHandoffs(rows)
  verifyEditors(rows, raw.mode)
  if (raw.mode === 'rehearsal' || keyboard) {
    assert(rows.every(row => ['plain', 'react'].includes(row.phase)))
    assert.equal(by(rows, 'execution-complete').length, 0)
    return
  }
  if (human) {
    assert.equal(by(rows, 'generated-gesture').length, 0)
    const pin = runners[platform].physical
    if (platform === 'ios') assert(raw.simulated === false && raw.build.includes(pin.build))
    else assert(raw.model === pin.model && raw.build === pin.fingerprint)
    assert.equal(rows.at(-1).name, 'execution-complete')
    assert.equal(one(by(rows, 'execution-complete')).exit, 0)
  }
  verifyScroll(rows, android, platform)
  verifyReader(rows, platform, human)
  verifyHaptics(rows, platform, human)
}
