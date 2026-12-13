import assert from 'node:assert/strict'

export function checkEditorTrace(trace, { sha, digest, platform }) {
  assert.equal(trace.sha, sha)
  assert.equal(trace.digest, digest)
  assert.equal(trace.error, '')
  assert.equal(trace.phase, 'Finished')
  assert.equal(trace.generation, 1)
  assert(trace.automated && trace.same)
  assert.equal(trace.native, '한가ab')
  assert.equal(trace.area, 'A나\nZ')
  const steps = ['initial', 'initial jamo', 'vowel', 'final', 'resyllabify', 'commit',
    'middle', 'delete', 'paste', 'end', 'rapid']
  assert.deepEqual(trace.baseline.map(row => row.step), steps)
  assert.deepEqual(trace.baseline.map(row => row.value),
    ['', 'ㄱ', '가', '각', '가가', '가가', '가가', '가', '한가', '한가', '한가ab'])
  assert.deepEqual(trace.hosted, trace.baseline, 'UITextInput or InputConnection diverged from the local OS baseline')
  for (const [i, row] of trace.hosted.entries()) {
    if (i > 0 && i <= 4) assert(row.marked[0] >= 0 && row.marked[1] === row.value.length)
    else assert.deepEqual(row.marked, [-1, -1])
  }
  assert.deepEqual(trace.hosted[6].selection, [1, 1])
  assert.deepEqual(trace.hosted[7].selection, [0, 0])
  assert.deepEqual(trace.hosted[10].selection, [4, 4])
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
  const marked = trace.baseline.slice(1, 5)
  assert.deepEqual(values.map(event => event.value), [...marked.map(row => row.value), '가', '한가', '한가a', '한가ab'])
  assert.deepEqual(input.filter(event => event.type === 'compositionupdate').map(event => event.data),
    marked.map(row => row.value.slice(...row.marked)))
  assert.equal(input.filter(event => event.type === 'compositionstart').length, 1)
  assert.equal(input.filter(event => event.type === 'compositionend').length, 1)
  assert.equal(input.filter(event => event.type === 'paste').length, 1)
  assert.deepEqual(values.slice(0, 4).map(e => e.composing), [true, true, true, true])
  assert(values.slice(0, 4).every(e => e.inputType === 'insertCompositionText' && !e.cancelable))
  const before = input.filter(event => event.type === 'beforeinput')
  assert.deepEqual(before.map(event => event.value), ['', 'ㄱ', '가', '각', '가가', '가', '한가', '한가a', '한가ab'])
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
