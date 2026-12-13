// Inspect a manually exported test-only trace. This does not establish a
// device's identity or replace the matrix runner's independent observations.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

const trace = JSON.parse(readFileSync(process.argv[2]))
const fixture = readFileSync(new URL('./assets/fixture.js', import.meta.url))
const result = JSON.parse(trace.output)
assert.equal(trace.sha, execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim())
assert.equal(trace.digest, createHash('sha256').update(fixture).digest('hex'))
assert.equal(trace.automated, false, 'Scripted input cannot substitute for a keyboard observation')
assert.equal(trace.error, '')
assert.equal(trace.phase, 'Finished')
assert.equal(trace.same, true)
assert.equal(result.value, '한가')
assert.equal(trace.native, result.value)
assert.deepEqual(result.emoji, ['A나Z', 2, 2])
function changes(rows) {
  assert(rows.length > 0 && rows.every((row, index) => BigInt(row.ns) > 0 &&
    (!index || BigInt(row.ns) >= BigInt(rows[index - 1].ns))))
  return rows.filter((row, index) => row.value !== (rows[index - 1]?.value ?? ''))
}
const baseline = changes(trace.baseline)
const hosted = changes(trace.hosted)
const values = rows => rows.map(row => row.value)
assert.deepEqual(values(hosted), values(baseline))
const expected = ['ㄱ', '가', '각', '가가', '가', '한가']
assert.deepEqual(values(hosted), expected)
for (const rows of [baseline, hosted]) {
  assert(rows.some(row => row.marked[0] >= 0 && row.marked[1] > row.marked[0]))
  assert.deepEqual(rows.at(-2).selection, [0, 0])
}
const events = result.events.filter(event => event.target === 'input')
const inputs = events.filter(event => event.type === 'input')
assert.deepEqual(values(inputs), expected)
assert.equal(inputs.at(-2).inputType, 'deleteContentBackward')
assert.equal(inputs.at(-1).inputType, 'insertFromPaste')
assert(result.events.some(event => event.type === 'focus' && event.target === 'textarea'))
let composing = false
let changesOfMark = 0
for (const [index, event] of events.entries()) {
  if (event.type === 'compositionstart') {
    assert(!composing)
    composing = true
  }
  if (event.type === 'compositionupdate') {
    assert(composing)
    changesOfMark++
  }
  if (event.type === 'compositionend') {
    assert(composing)
    composing = false
  }
  if (event.type === 'input') {
    assert(event.trusted)
    assert.equal(events[index - 1]?.type, 'beforeinput')
    assert.equal(events[index - 1].inputType, event.inputType)
    if (event.composing) assert(composing)
  }
}
assert(!composing && changesOfMark > 0)
console.log(JSON.stringify({ sha: trace.sha, digest: trace.digest, changes: expected.length,
  changesOfMark, baseline, hosted, physicalAttestation: 'REQUIRES INDEPENDENT DEVICE EVIDENCE' }, null, 2))
