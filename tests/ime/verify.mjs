import assert from 'node:assert/strict'

export function checkEditorTrace(trace, { sha, digest, platform }) {
  assert.equal(trace.sha, sha)
  assert.equal(trace.digest, digest)
  assert.equal(trace.error, '')
  assert.equal(trace.phase, 'Finished')
  assert.equal(trace.generation, 1)
  assert(trace.automated && trace.same)
  const prefix = '한가ab👩🏽‍💻'
  const joined = prefix + '닭', split = prefix + '달가', pasted = prefix + '달🇰🇷'
  if (platform === 'android') {
    assert.deepEqual(trace.ownership, [
      { mode: 'restore', events: 'DAD', offset: [7, 9], released: true },
      { mode: 'replace', events: 'D', offset: [0, 0], released: true },
      { mode: 'dispose', events: 'D', offset: [0, 0], released: true },
      { mode: 'static', released: true }
    ])
    const [before, small, restored] = trace.resize
    assert.deepEqual(trace.resize.map(frame => frame.scrollable), [false, true, false])
    assert(Number.isSafeInteger(small.height) && small.height > 0 && small.height < before.height)
    assert.equal(restored.height, before.height)
    for (const frame of trace.resize) {
      assert.equal(frame.detached, 0)
      assert(frame.focused && frame.same && frame.intact)
    }
    const proof = trace.rollover
    assert.equal(proof.opened, true)
    assert.equal(proof.active, true)
    assert.equal(proof.current, '닭')
    assert.deepEqual(proof.retired, [false, false, false, false])
    assert(Number.isSafeInteger(proof.before.submitted) && proof.before.submitted > 0)
    assert.deepEqual(proof.before, { value: joined, selection: [12, 12], marked: [11, 12],
      submitted: proof.before.submitted })
    assert.deepEqual(proof.after, proof.before)
  }
  assert.equal(trace.native, pasted)
  assert.equal(trace.area, 'A나\nZ')
  const steps = ['initial', 'initial jamo', 'vowel', 'final', 'resyllabify', 'commit',
    'middle', 'delete', 'paste', 'end', 'rapid',
    'emoji prefix', 'compound final', 'split final', 'compound commit', 'replace vowel', 'flag paste']
  assert.deepEqual(trace.baseline.map(row => row.step), steps)
  assert.deepEqual(trace.baseline.map(row => row.value),
    ['', 'ㄱ', '가', '각', '가가', '가가', '가가', '가', '한가', '한가', '한가ab',
      prefix, joined, split, split, split, pasted])
  assert.deepEqual(trace.hosted, trace.baseline, 'UITextInput or InputConnection diverged from the local OS baseline')
  for (const [i, row] of trace.hosted.entries()) {
    if (i > 0 && i <= 4) assert(row.marked[0] >= 0 && row.marked[1] === row.value.length)
    else if (i === 12 || i === 13) assert.deepEqual(row.marked, [11, i], row.step)
    else assert.deepEqual(row.marked, [-1, -1])
  }
  assert.deepEqual(trace.hosted[6].selection, [1, 1])
  assert.deepEqual(trace.hosted[7].selection, [0, 0])
  assert.deepEqual(trace.hosted[10].selection, [4, 4])
  assert.deepEqual(trace.hosted.slice(11).map(row => row.selection),
    [[11, 11], [12, 12], [13, 13], [13, 13], [12, 13], [16, 16]])
  assert(trace.events.length > 12 && trace.events.every(event => event.main))
  assert(trace.events.some(event => event.phase === 'stale' && event.view === 2 && event.sequence > 0))
  const submitted = trace.events.filter(event => event.phase === 'submitted')
  assert(submitted.every((event, index) => event.sequence === index + 1))
  assert(submitted.some(event => event.intent === 8))
  const result = JSON.parse(trace.output)
  assert.equal(result.value, trace.native)
  assert.equal(result.area, trace.area)
  assert.deepEqual(result.emoji, ['A나Z', 2, 2])
  assert(result.lagMs >= 125)
  const input = result.events.filter(event => event.target === 'input')
  const values = input.filter(event => event.type === 'input')
  const marked = trace.baseline.filter(row => row.marked[0] !== -1)
  assert.deepEqual(values.map(event => event.value), [
    ...marked.slice(0, 4).map(row => row.value), '가', '한가', '한가a', '한가ab', prefix, joined, split, pasted
  ])
  assert.deepEqual(input.filter(event => event.type === 'compositionupdate').map(event => event.data),
    marked.map(row => row.value.slice(...row.marked)))
  assert.equal(input.filter(event => event.type === 'compositionstart').length, 2)
  assert.equal(input.filter(event => event.type === 'compositionend').length, 2)
  assert.equal(input.filter(event => event.type === 'paste').length, 2)
  assert.deepEqual(values.slice(0, 4).map(e => e.composing), [true, true, true, true])
  assert(values.slice(0, 4).every(e => e.inputType === 'insertCompositionText' && !e.cancelable))
  const before = input.filter(event => event.type === 'beforeinput')
  assert.deepEqual(before.map(event => event.value),
    ['', 'ㄱ', '가', '각', '가가', '가', '한가', '한가a', '한가ab', prefix, joined, split, pasted])
  assert.deepEqual(values.slice(8).map(e => [e.data, e.start, e.end, e.composing, e.inputType]), [
    ['👩🏽‍💻', 11, 11, false, 'insertText'],
    ['닭', 12, 12, true, 'insertCompositionText'],
    ['달가', 13, 13, true, 'insertCompositionText'],
    ['🇰🇷', 16, 16, false, 'insertFromPaste']
  ])
  assert.deepEqual([before[11].start, before[11].end, before[11].data], [12, 13, '🇰🇷'])
  assert.equal(values[7].data, 'b')
  assert.equal(values[4].inputType, 'deleteContentBackward')
  assert.equal(values[5].inputType, 'insertFromPaste')
  for (const [index, event] of input.entries()) {
    if (event.type !== 'input') continue
    const before = input[index - 1]
    assert.equal(before.type, 'beforeinput')
    assert.equal(before.inputType, event.inputType)
    assert(before.trusted && event.trusted)
  }
  assert.equal(input.filter(e => e.type === 'beforeinput' && e.data === '!' && e.cancelable).length, 1)
  assert.deepEqual(result.events.filter(e => e.type === 'focus').map(e => e.target), ['input', 'textarea'])
  assert.deepEqual(result.events.filter(e => e.type === 'blur').map(e => e.target), ['input', 'textarea'])
  assert(result.events.some(e => e.inputType === 'insertLineBreak' && e.type === 'input' && e.target === 'textarea'))
  return { engine: 'domport', host: 'runtime', adapter: platform === 'ios' ? 'uikit' : 'android-view',
    physical: false, fallback: false, hostTests: 'host.log', fixtureSha256: digest,
    script: result, baselineSteps: steps.length, rejectedStale: trace.events.filter(e => e.phase === 'stale').length,
    physicalObservation: 'NOT RUN', reactControlledInput: 'NOT RUN', raw: 'ime.json' }
}
