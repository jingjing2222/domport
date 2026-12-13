import { test } from 'node:test'
import assert from 'node:assert/strict'
import { checkHierarchy, checkKeyboardProgress } from './checks.mjs'

// Unit-test the evidence validator. Actual acceptance always requires fresh
// XCTest and UI Automator output, screenshots and the independent receipts.
for (const [platform,tree] of [
  ['ios', "label: 'Vue'\nidentifier: 'action', label: 'Count 1'\nidentifier: 'note'\nlabel: 'Step 1'"],
  ['android', '<node text="Vue"/><node text="COUNT 1"/><node class="android.widget.EditText"/><node text="Step 1"/>'],
]) {
  test(platform + ' rejects a web view, absent tooltip, stale label and surviving editor', () => {
    const check = text => checkHierarchy(platform, 'vue-client', 'count1', text)
    check(tree)
    assert.throws(() => check(tree + ' WKWebView'))
    assert.throws(() => check(tree + ' android.webkit.WebView'))
    assert.throws(() => check(tree.replace('Step 1', '')))
    assert.throws(() => check(tree.replace(/count 1/i, 'Count 0')))
    assert.throws(() => checkHierarchy(platform,'vue-client','closed',tree))
  })
}

test('iOS hydration requires each focused prefix before release even with the expected final value', () => {
  const word = 'preserved'
  const typed = { event:'typed', editor:word, focused:true }
  const prefixes = Array.from(word, (_, i) => ({ event:'prefix', editor:word.slice(0,i+1), focused:true }))
  const events = [{event:'prefix',editor:'',focused:true}, ...prefixes, typed]
  const check = rows => checkKeyboardProgress({events:rows}, {mode:'hydrate'})
  check(events)
  checkKeyboardProgress({events:[]}, {mode:'client'})
  for (const change of [
    rows => rows.splice(0,1), rows => rows.splice(2,1),
    rows => rows.splice(4,0,rows[3]), rows => { rows[1].focused = false },
    rows => { rows[2].editor = 'prr' }, rows => rows.unshift(rows.pop()),
    rows => rows.push(typed), rows => { rows[2].editor = word.slice(0,2).toUpperCase() }
  ]) {
    const copy = structuredClone(events)
    change(copy)
    assert.throws(() => check(copy), {code:'ERR_ASSERTION'})
  }
  assert.throws(() => checkKeyboardProgress({events}, {mode:'client'}), {code:'ERR_ASSERTION'})
})
