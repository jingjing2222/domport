import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { identifier, stableJSON } from '../codegen/shared.mjs'
import { run } from '../codegen/main.mjs'
const bytes = file => readFileSync(new URL('../' + file, import.meta.url))
const read = file => JSON.parse(bytes(file))

test('freeze both verification stages and the full WordPress cross product', () => {
  const m = read('matrix/applications.json')
  assert.equal(m.criteria.length, m.criteriaCount)
  assert.equal(new Set(m.criteria.map(c => c.id)).size, m.criteriaCount)
  assert.equal(m.checks.length, 13)
  for (const key of m.checks) assert.equal(m.criteria.filter(c => c.check === key).length, m.criteriaByCheck[key])
  assert.equal(m.primaryResults, 52)
  assert.equal(m.wordpressModeRuns, 48)
  assert.deepEqual(m.wordpressCases, ['classic', 'block'].flatMap(theme =>
    Object.keys(read('matrix/sites.json').wordpress.layouts).map(layout => theme + '-' + layout)))
  for (const suite of ['wpt', 'test262']) {
    const s = read('matrix/standards.json')[suite]
    assert.match(s.commit, /^[a-f0-9]{40}$/)
    assert.equal(new Set(s.mandatory).size, s.mandatoryFiles)
    assert(s.mandatoryVariants >= s.mandatoryFiles)
  }
})

test('capability IDs and method numbers are permanent and target-specific', () => {
  const { contracts } = read('fixtures/extensions.json')
  assert.equal(new Set(contracts.map(c => c.id)).size, 3)
  for (const os of ['ios', 'android']) {
    const linked = contracts.filter(c => c.targets.includes(os))
    assert.deepEqual(linked.map(c => c.id), ['domport.haptics', 'domport.' + os + '.probe'])
    assert.deepEqual(linked.filter(c => !c.testOnly).map(c => c.id), ['domport.haptics'])
    assert(linked.every(c => c.major === 1 && c.methods[0].id === 1))
  }
})

test('generator front end rejects unknown kinds and shares stable output', async () => {
  assert.equal(identifier('live-activities', 'pascal'), 'LiveActivities')
  assert.equal(identifier('LiveActivities', 'snake'), 'live_activities')
  assert.throws(() => identifier('1st'))
  assert.equal(stableJSON({ b: 2, a: [4, 2] }), stableJSON({ a: [4, 2], b: 2 }))
  await assert.rejects(run(['not-a-generator']), { code: 'DP001' })
})

test('fixture bytes match pinned digests', () => {
  const hash = value => createHash('sha256').update(value).digest('hex')
  for (const [name, expected] of Object.entries(read('fixtures/sha256.json'))) {
    assert.equal(hash(bytes('fixtures/' + name)), expected, name)
  }
})
