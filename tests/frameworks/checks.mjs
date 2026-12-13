import assert from 'node:assert/strict'
import { typedValue } from '../../examples/frameworks/build.mjs'

export function checkReport(name, report) {
  const hydrate = name.endsWith('-hydrate')
  assert.equal(report.hydration, hydrate)
  assert.equal(report.preservedButton, true)
  assert.equal(report.preservedInput, true)
  assert.deepEqual(report.errors, [])
  assert.deepEqual(report.responses, ['1','2'])
  assert.deepEqual(report.clicks, [1,2].map(count => ({count, type:'click', trusted:true, target:'action'})))
  for (const phase of ['commits','frames']) {
    const observations = report[phase]
    assert.equal(observations.length, 3, name + ' ' + phase)
    for (const [count, event] of observations.entries()) {
      const width = count === 1 ? 176 : 224
      assert.equal(event.count, count)
      assert.equal(event.label, 'Count ' + count)
      assert.equal(event.tip, 'Step ' + count)
      assert.equal(event.width, width)
      assert.equal(event.hintWidth, 96)
      assert.equal(event.delta, width - 96)
      assert.equal(event.margin, (width - 96) + 'px')
      assert.equal(event.note, hydrate ? typedValue : '')
      if (!count) assert.equal(event.active, hydrate)
      assert.equal(event.sameInput, true)
      assert.equal(event.sameButton, true)
    }
  }
}

// Clicking a button may focus it or leave focus on a text field, depending
// on platform conventions. Keep both raw observations. Compare focus at the
// hydration boundary, then compare text, node identity, layout and events.
export function normalized(report) {
  checkReport((report.hydration ? 'app-hydrate' : 'app-client'), report)
  const copy = structuredClone(report)
  for (const phase of ['commits','frames']) for (const step of copy[phase].slice(1)) delete step.active
  return copy
}

export function checkRequests(fixture, requests) {
  assert.equal(requests.length, 6)
  const files = requests.filter(r => r.method === 'GET')
  assert.deepEqual(files.map(r=>r.path).sort(), Object.keys(fixture.files).sort())
  for (const entry of files) assert.equal(entry.sha256, fixture.hashes[entry.path])
  assert.deepEqual(requests.filter(r=>r.method === 'POST').map(r=>[r.path,r.body]), [['action','1'],['action','2']])
}

export function checkSnapshots(snapshots, fixture, observations) {
  const { name, mode } = fixture
  assert.equal(snapshots.length, mode === 'hydrate' ? 4 : 3)
  for (const snapshot of snapshots) {
    assert.equal(snapshot.name, name)
    assert.equal(snapshot.digest, fixture.digest)
    assert.deepEqual(snapshot.diagnostics, [])
    assert.equal(snapshot.generation, snapshots[0].generation)
    for (const key of ['note','action','hint']) assert.equal(snapshot.nodes[key].id, snapshots[0].nodes[key].id)
  }
  if (mode === 'hydrate') {
    assert.equal(snapshots[0].report, null)
    assert.deepEqual(snapshots[0].requests.map(item => item.path), ['index.html'])
  }
  for (const [count, snapshot] of snapshots.slice(-3).entries()) {
    const { report, nodes } = snapshot
    const width = count === 1 ? 176 : 224
    assert.equal(nodes.action.frame.width, width)
    assert.equal(nodes.hint.frame.x - nodes.action.frame.x, width - 96)
    assert.equal(nodes.action.text, 'Count ' + count)
    assert.equal(nodes.hint.text, 'Step ' + count)
    assert.equal(report.clicks.length, count)
    assert.equal(report.commits.length, count + 1)
    assert.equal(report.frames.length, count + 1)
    assert.equal(report.responses.length, count)
    assert.deepEqual(report.errors, [])
    assert.equal(snapshot.requests.length, count ? count + 4 : 3)
  }
  const { report, requests } = snapshots.at(-1)
  checkReport(name, report)
  checkRequests(fixture, requests)
  for (const engine of ['chromium', 'webkit']) {
    const browser = observations[engine][name]
    assert.equal(browser.digest, fixture.digest)
    assert.deepEqual(normalized(report), normalized(browser.report))
  }
}

// The simulator records native edit callbacks while server HTML is still
// active. Checking just the last value would hide a lost key or lost focus.
export function checkKeyboardProgress(trace, fixture) {
  const reports = trace.events.filter(row => ['prefix','typed'].includes(row.event))
  const expected = []
  if (fixture.mode === 'hydrate') {
    for (let i=0; i<=typedValue.length; ++i)
      expected.push({event:'prefix', editor:typedValue.slice(0,i), focused:true})
    expected.push({event:'typed', editor:typedValue, focused:true})
  }
  assert.deepEqual(reports,expected,'Unexpected iOS typing sequence before hydration')
}

export function checkNative(trace, fixture, observations) {
  const { records, events, name, phase, uiThread, documentThread, stackSize } = trace
  const hydrate = fixture.mode === 'hydrate'
  assert.equal(name, fixture.name)
  assert.equal(phase, 'closed')
  assert(uiThread > 0 && documentThread > 0 && uiThread !== documentThread)
  assert(stackSize >= 4 * 1024 * 1024, 'Document thread stack ' + stackSize)
  checkSnapshots(records.map(record => record.snapshot), fixture, observations)
  assert.deepEqual(records.map(record => record.phase),
    [...(hydrate ? ['server'] : []),'count0','count1','count2'])
  const of = event => events.filter(row => row.event === event)
  const revisions = records.map((_, index) => index + 1)
  // An extra stale frame cannot be hidden by a later correction. Each
  // settled state must be the sole transaction for its phase.
  assert.deepEqual(records.map(row => row.revision), revisions)
  assert.deepEqual(of('mount').map(row => row.revision), revisions)
  assert.equal(of('commit').length, 1)
  assert.equal(of('failed').length, 0)
  assert.deepEqual(of('typed').map(({editor, focused}) => [editor, focused]), hydrate ? [[typedValue, true]] : [])
  assert.deepEqual(of('closed').map(row => row.status), [0])
  assert.deepEqual(of('mount').map(row => row.revision), of('ack').map(row => row.revision))
  assert.deepEqual(of('tap').map(row => row.ns), of('delivery').map(row => row.ns))
  assert.equal(new Set(of('tap').map(row => row.ns)).size, of('tap').length)
  const actionTaps = of('tap').filter(({y}) => {
    const frame = records[0].native.action
    return y >= frame.y && y < frame.y + frame.height
  })
  assert.equal(actionTaps.length, 2)
  for (const [index, tap] of of('tap').entries()) {
    const delivery = of('delivery')[index]
    for (const key of ['generation','revision','id','x','y']) assert.equal(delivery[key], tap[key])
    assert(events.indexOf(tap) < events.indexOf(delivery))
  }
  for (const [index, tap] of actionTaps.entries()) {
    const { snapshot, revision, native:{action} } = records.slice(-3)[index]
    assert.equal(tap.generation, snapshot.generation)
    assert.equal(tap.revision, revision)
    assert(tap.x >= action.x && tap.x < action.x + action.width)
  }
  for (const row of records) {
    assert(of('ack').some(event => event.revision === row.revision))
    for (const key of ['note','action','hint']) {
      const view = row.native[key]
      const dom = row.snapshot.nodes[key]
      assert.equal(view.id, dom.id)
      assert.equal(view.object, records[0].native[key].object)
      assert(view.object)
      for (const prop of ['x','y','width','height']) assert(Math.abs(view[prop] - dom.frame[prop]) <= 1,
        [name, row.phase, key, prop, view[prop], dom.frame[prop]].join(' '))
    }
    if (hydrate && row.phase !== 'server') assert.equal(row.editor, typedValue)
    if (hydrate && row.phase === 'count0') assert.equal(row.focused, true)
  }
  console.log('PASS native', name, records.length, 'mounted states,', actionTaps.length, 'action taps')
}

/** Independently check the hierarchy exposed by the operating system. These
 * records are captured by XCTest / UI Automator outside the host process. */
export function checkHierarchy(platform, name, phase, tree, nodes) {
  assert.doesNotMatch(tree, /(?:WK|UI)?WebView|android\.webkit/i, 'Embedded web view detected')
  if (phase === 'closed') {
    assert.doesNotMatch(tree, /android\.widget\.EditText|:id\/domport_\d+|identifier: 'domport\.node\.\d+'/)
    return
  }
  const count = phase === 'server' ? '0' : phase.slice(-1)
  const heading = name.startsWith('react-') ? 'React DOM' : 'Vue'
  const {action, note} = nodes
  for (const {id} of [action, note]) assert(Number.isSafeInteger(id) && id > 0)
  assert.notEqual(action.id, note.id)
  if (platform === 'ios') {
    assert(tree.includes("label: '" + heading + "'"))
    assert(tree.includes("label: 'Step " + count + "'"))
    function control(role, id, label) {
      const key = "identifier: 'domport.node." + id + "'"
      const matches = tree.split('\n').filter(line => line.includes(key))
      assert.equal(matches.length, 1, key)
      assert(matches[0].includes(role + ',') && matches[0].includes("label: '" + label + "'"), matches[0])
    }
    control('Button', action.id, 'Count ' + count)
    control('TextField', note.id, 'Note')
  } else {
    assert.equal(platform, 'android')
    assert(tree.includes('text="' + heading + '"'))
    assert(tree.includes('text="Step ' + count + '"'))
    // Check the UI Automator attributes on the same virtual view. The
    // provider keeps the accessible name separate from editable text.
    function control(role, id, label) {
      const key = 'resource-id="dev.domport.frameworks:id/domport_' + id + '"'
      const matches = (tree.match(/<node\b[^>]*>/g) ?? []).filter(row => row.includes(key))
      assert.equal(matches.length, 1, key)
      const [row] = matches
      assert(row.includes('class="android.widget.' + role + '"') && row.includes('content-desc="' + label + '"'), row)
      if (role === 'Button') assert(row.includes('clickable="true"'))
    }
    control('Button', action.id, 'Count ' + count)
    control('EditText', note.id, 'Note')
  }
}
