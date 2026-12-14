import assert from 'node:assert/strict'
import test from 'node:test'
import { checkSubtests, verifyInventory } from './inventory.mjs'

test('reference enumeration refuses missing and substituted names, including equal totals', () => {
  assert.throws(() => checkSubtests([]), /denominator/)
  const subtests = Array.from({ length: 1251 }, (_, i) => ({ name: 'substitute-' + i }))
  assert.throws(() => checkSubtests([{ path: 'unrelated.html', subtests }]), /changed WPT subtest/)
})

test('a modified harness cannot self-certify by updating its receipt', () => {
  for (const suite of ['wpt', 'test262'])
    assert.throws(() => verifyInventory(suite, '{"harness/assert.js":""}'), /Changed pinned/)
  assert.throws(() => verifyInventory('unselected', '[]'))
})
