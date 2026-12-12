import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

const trace = JSON.parse(readFileSync(process.argv[2]))
const fixture = readFileSync(new URL('./assets/fixture.js', import.meta.url))
assert.equal(trace.sha, execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim())
assert.equal(trace.digest, createHash('sha256').update(fixture).digest('hex'))
assert.equal(trace.automated, false)
assert.equal(trace.error, '')
assert.equal(trace.phase, trace.screenReader)
assert(['VoiceOver', 'TalkBack'].includes(trace.screenReader))
const usingAssistiveAPI = event => trace.screenReader === 'VoiceOver' ? event.voiceOver : event.touchExploration
const reviewed = trace.events.filter(event => event.main && usingAssistiveAPI(event))
const actions = reviewed.filter(event => event.phase === 'action')
const focus = reviewed.filter(event => event.phase === 'focus').map(e => e.node)
assert(focus.includes(4) && focus.includes(5), 'No observed assistive focus on the editor and action')
assert(actions.some(event => event.node === 4 && event.action === 2))
assert(actions.some(event => event.node === 5 && event.action === 1))
assert(!actions.some(event => event.node === 7))
assert(trace.snapshots.every(s => !s.rows.some(row => row.name.includes('Never announce'))))
assert(trace.snapshots.some(s => s.hasView && s.rows.some(row => row.name === 'Save reader')))
const saved = trace.snapshots.find(s => !s.hasView && s.same && s.focused === 5 &&
  s.rows.some(row => row.name === 'Your name' && row.value === 'Mina') &&
  s.rows.some(row => row.name === 'Saved Mina') && s.rows.some(row => row.name === 'Save again'))
assert(saved, 'No independently observed save with retained logical focus')
console.log(JSON.stringify({ sha: trace.sha, screenReader: trace.screenReader, focus, actions,
  retainedFocus: saved.focused, physicalAttestation: 'REQUIRES INDEPENDENT DEVICE EVIDENCE' }, null, 2))
