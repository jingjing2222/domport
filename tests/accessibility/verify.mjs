import assert from 'node:assert/strict'

export function checkAccessibilityTrace(trace, { sha, digest, platform }) {
  assert.equal(trace.sha, sha)
  assert.equal(trace.digest, digest)
  assert.equal(trace.error, '')
  assert.equal(trace.phase, 'Retired')
  assert.equal(trace.generation, 1)
  assert(trace.automated && trace.disabledRejected && trace.retiredRejected)
  assert(trace.events.length > 8 && trace.events.every(event => event.main))
  assert.deepEqual(trace.events.filter(e => e.phase === 'action').map(e => [e.node, e.action]),
    [[4, 2], [5, 1], [5, 1], [9, 4]])
  const stages = trace.snapshots.map(s => s.phase)
  assert.deepEqual(stages, ['Ready', 'Flattened', 'Finished'])
  const [first, flat, final] = trace.snapshots
  assert(first.hasView && !flat.hasView && !final.hasView && first.revision < flat.revision)
  assert.equal(flat.focused, 5)
  assert.equal(final.focused, 5)
  assert(trace.snapshots.every(snapshot => snapshot.same))
  const roles = ['heading', 'editor', 'button', 'button', 'checkbox', 'slider', 'link', 'text', 'text']
  for (const [index, stage] of trace.snapshots.entries()) {
    const names = ['Reader list', 'Your name', index ? 'Save again' : 'Save reader', 'Unavailable',
      'Reminders', 'Number of copies', 'Privacy', ['Waiting', 'Saved Mina', 'Updated 2 Mina'][index],
      '안녕 World שלום']
    assert.deepEqual(stage.rows.map(r => r.name), names)
    assert.deepEqual(stage.rows.map(r => r.role), roles)
    for (const entry of stage.rows) {
      const [x, y, w, h] = entry.frame
      assert([x, y, w, h].every(Number.isFinite) && w > 0 && h > 0)
    }
    const [, editor, action, disabled, toggle, slider] = stage.rows
    assert.match(editor.hint, /Enter a first name/)
    assert.match(editor.hint, /Required/i)
    if (index) assert.equal(editor.value, 'Mina')
    assert.equal(action.selected, index > 0)
    assert.equal(toggle.value, index ? 'Checked' : 'Unchecked')
    assert.equal(slider.value, index === 2 ? '5' : '3')
    assert.equal(disabled.disabled, true)
    assert.equal(stage.rows.at(-1).textPath, true, 'W03 visual fragments were lost')
  }
  return { engine: 'domport', host: 'runtime', adapter: platform === 'ios' ? 'uikit' : 'android-view',
    physical: false, fallback: false, hostTests: 'host.log', fixtureSha256: digest, stages,
    order: first.rows.map(row => row.name), focusedAfterFlattening: flat.focused,
    physicalObservation: 'NOT RUN', raw: 'accessibility.json' }
}
