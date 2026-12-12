import { test } from 'node:test'
import assert from 'node:assert/strict'
import { checkHierarchy } from './checks.mjs'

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
