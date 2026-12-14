import assert from 'node:assert/strict'
import { digest } from '../harness/evidence.mjs'

// Derived from the unmodified Git trees in contracts/matrix/standards.json.
// reference-inventory.mjs rebuilds these bytes from the pinned sources.
const sealed = Object.freeze({
  test262: '5f4332b70f4479526bdf4a677a069765132e9d75a86b57105cbd95e3393a7a0d',
  wpt: 'b2e04d4ff5ad08a731caa6b7e4059c484f7dbe58e3135d0585c0269cdb0fc511'
})
export function verifyInventory(suite, bytes) {
  assert(Object.hasOwn(sealed, suite))
  assert.equal(digest(bytes), sealed[suite], 'Changed pinned ' + suite + ' input or harness')
  return sealed[suite]
}

// Both pinned reference browsers emitted this complete list. Completion
// order inside each file can change. Test names and membership cannot.
export function checkSubtests(rows) {
  const groups = rows.map(row => [row.path, row.subtests.map(t => t.name).sort()])
  const count = groups.reduce((n, [, names]) => n + names.length, 0)
  assert.equal(count, 1251, 'WPT subtest denominator')
  const hash = digest(JSON.stringify(groups))
  assert.equal(hash, '0cb700d5120268cc7e1a92dfa71a9eb8f72ef31b269ebcf3087a7df9d0b12ee7',
    'Missing or changed WPT subtest')
  return { count, hash }
}
