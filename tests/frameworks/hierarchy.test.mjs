import { test } from 'node:test'
import assert from 'node:assert/strict'
import { checkHierarchy, checkKeyboardProgress } from './checks.mjs'

// The actual suites supply these IDs from the mounted document receipt and
// the hierarchy from a separate XCTest or UI Automator process.
const nodes = {note:{id:16},action:{id:17}}
for (const [platform,tree] of [
  ['ios', "label: 'Vue'\nButton, identifier: 'domport.node.17', label: 'Count 1'\nTextField, identifier: 'domport.node.16', label: 'Note'\nlabel: 'Step 1'"],
  ['android', '<node text="Vue"/><node resource-id="dev.domport.frameworks:id/domport_17" class="android.widget.Button" content-desc="Count 1" clickable="true"/><node resource-id="dev.domport.frameworks:id/domport_16" class="android.widget.EditText" content-desc="Note"/><node text="Step 1"/>'],
]) {
  test(platform + ' matches native roles, document IDs and current labels', () => {
    const check = text => checkHierarchy(platform, 'vue-client', 'count1', text, nodes)
    check(tree)
    assert.throws(() => check(tree + ' WKWebView'))
    assert.throws(() => check(tree + ' android.webkit.WebView'))
    assert.throws(() => check(tree.replace('Step 1', '')))
    assert.throws(() => check(tree.replace('Count 1', 'Count 0')))
    assert.throws(() => check(tree.replace('Note', 'Other')))
    assert.throws(() => check(tree.replace('17', '16')))
    assert.throws(() => check(tree.replace('Button', 'TextView')))
    assert.throws(() => check(tree.replace('Count 1', 'Count 0') + ' label: \'Count 1\' text="Count 1"'))
    assert.throws(() => checkHierarchy(platform,'vue-client','closed',tree))
    checkHierarchy(platform,'vue-client','closed','')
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
