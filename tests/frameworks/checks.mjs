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
