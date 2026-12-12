import assert from 'node:assert/strict'
import { checkSubtests } from '../inventory.mjs'
import { pins } from '../sources.mjs'
import { digest } from './server.mjs'

const pinned = pins.wpt
const lines = bytes => bytes.toString('utf8').trimEnd().split(/\r?\n/).map(line => JSON.parse(line))
const noFallback = ['mock', 'fallback', 'skipped', 'flaky', 'provisional', 'timedOut']

// Check raw upstream statuses, including failing cases, independently of
// both the example's process exit status and the harness output reporter.
export function verifyWPT(bytes, manifest, {sha, platform, arch}) {
  assert.equal(manifest.sha, sha)
  assert.equal(manifest.platform, platform)
  assert.equal(manifest.tree, pinned.tree)
  assert.equal(manifest.commit, pinned.commit)
  assert.deepEqual(manifest.cases.map(c => c.path), pinned.mandatory)
  assert.equal(manifest.cases.length, pinned.mandatoryVariants)
  const rows = lines(bytes)
  assert.equal(rows.length, manifest.cases.length, 'WPT result count')
  const files = Object.create(null)
  let assertions = 0, failedSubtests = 0, failed = 0
  for (const [i, row] of rows.entries()) {
    const test = manifest.cases[i]
    const {hash, path, url} = test
    assert.match(hash, /^[a-f0-9]{64}$/)
    const location = new URL(url)
    assert.equal(location.protocol, 'https:')
    assert.equal(location.pathname, '/' + path.replace(/\.window\.js$/, '.window.html'))
    assert.equal(location.search, '')
    for (const [key, expected] of Object.entries({
      suite:'wpt', sha, platform, os:platform, arch, commit:pinned.commit, tree:pinned.tree,
      path, hash, url
    })) assert.equal(row[key], expected, path+' '+key)
    assert(!files[path], 'Duplicate source '+path)
    assert(Number.isSafeInteger(row.elapsedMs) && row.elapsedMs >= 0)
    assert(Array.isArray(row.subtests))
    assert(row.harness && Object.hasOwn(row.harness, 'status'))
    const failures = row.subtests.filter(test => test.status !== 0)
    const names = new Set()
    for (const result of row.subtests) {
      assert.equal(typeof result.name, 'string')
      assert(Object.hasOwn(result, 'message') && (result.message === null || typeof result.message === 'string'))
      assert(Number.isInteger(result.status) && result.status >= 0 && result.status <= 4)
      names.add(result.name)
    }
    const ok = row.failure == null && row.complete === true && row.started === true &&
      row.configured === true && row.harness.status === 0 && row.subtests.length > 0 &&
      row.subtests.length === names.size && failures.length === 0 &&
      noFallback.every(flag => !row[flag])
    assert.equal(row.status, ok ? 'PASS' : 'FAIL', 'Inconsistent WPT verdict for '+path)
    assertions += row.subtests.length
    failedSubtests += failures.length
    if (!ok) failed++
    files[path] = {
      status: row.status, sourceSHA256: hash, harness: row.harness,
      assertions: row.subtests.length, failed: failures.length, durationMs: row.elapsedMs
    }
  }
  if (!failed) checkSubtests(rows)
  return {
    commit:pinned.commit, tree:pinned.tree, inventoryPaths:pinned.inventoryPaths,
    inventorySHA256:pinned.inventorySHA256, files, assertions, failedSubtests, failed,
    rawSHA256:digest(bytes), scope:'pinned mandatory variants', exclusions:[],
    unsupported:rows.filter(row => !row.complete).map(row => row.path)
  }
}

export function checkTransport(bytes, manifest) {
  const requests = lines(bytes)
  const delivered = new Map()
  for (const item of requests) {
    assert.equal(item.allowed,true,'Missing pinned resource '+item.path)
    const expected = '/html/semantics/scripting-1/the-script-element/script-not-found-not-executed.py'
    assert.equal(item.status,item.path===expected?404:200,'Transport status for '+item.path)
    delivered.set(item.path, 1 + (delivered.get(item.path) ?? 0))
  }
  for (const test of manifest.cases) {
    const pathname = new URL(test.url).pathname
    assert.equal(delivered.get(pathname),1,'Missing or duplicate navigation '+pathname)
    if (test.path.endsWith('.window.js')) assert.equal(delivered.get('/'+test.path),1,'Missing window script '+test.path)
  }
  for (const path of ['/resources/testharness.js', '/resources/testharnessreport.js']) {
    assert(delivered.get(path) >= manifest.cases.length, 'Missing upstream harness '+path)
  }
  return digest(bytes)
}
