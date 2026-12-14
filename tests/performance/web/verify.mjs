import assert from 'node:assert/strict'
import { canonical, digest } from './visual.mjs'

function ns(value, label) {
  assert.match(value, /^(?:0|[1-9][0-9]{0,19})$/, label)
  return BigInt(value)
}

const resource = ({ method, status, routeSHA256, headersSHA256, scheduleSHA256, bytes, sha256, chunks, lastAtMs }) =>
  ({ method, status, routeSHA256, headersSHA256, scheduleSHA256, bytes, sha256, chunks, lastAtMs })

// Bind the full S06 weather response, the visible journal and the Ridge
// action independently of the server's account of delivered bytes.
export function verifyStreamSource(source, entry) {
  assert.equal(digest(canonical(source)), '41bd55eb128c907f2aa4d962b920cfff2872cff7f95570c23f3a32a5fc314653')
  assert.equal(entry.sha256, source.composedSHA256)
  assert.equal(entry.bytes, 596)
  assert.equal(entry.chunks, 2)
  const offset = source.firstFlightBytes
  assert.equal(entry.scheduleSHA256, digest(canonical([
    { offset: 0, size: offset, atMs: 0 },
    { offset, size: entry.bytes - offset, atMs: 0, waitForVisible: true }
  ])))
}

// Check one server receipt independently of the timing verdict. The caller
// still needs device identity, native pixels, a matched physical WebView and
// presented input latency. A successful receipt alone certifies none of those.
export function verifyWebTrial(scene, trial, trace, identity) {
  assert.ok(Number.isSafeInteger(trial.index) && trial.index >= 0)
  assert.equal(trace.index, trial.index)
  assert.equal(scene.key, trial.site ? trial.scene + '/' + trial.site : trial.scene)
  assert.equal(scene.scene, trial.scene)
  assert.equal(trace.key, scene.key)
  assert.equal(scene.network, trial.network)
  const streaming = trial.scene === 'streaming'
  assert.equal(scene.network, streaming ? 'tail-held' : 'loopback')
  assert.ok(['cold-reset','warm-primed'].includes(trial.cache))
  assert.ok(['native','webview','domport'].includes(trial.host))
  assert.equal(trace.complete, true)
  assert.equal(trace.error, null)
  assert.equal(trace.apiDelayMs, 0)
  assert.equal(trace.waitsForAPI, false)
  assert.equal(trace.payloadSHA256, scene.payloadSHA256)
  assert.equal(trace.originSHA256, scene.originSHA256)
  for (const field of ['caSHA256','leafSHA256','originSHA256']) assert.match(trace[field], /^[a-f0-9]{64}$/)
  if (identity) {
    assert.equal(trace.caSHA256, identity.caSHA256)
    assert.equal(trace.leafSHA256, identity.leafSHA256)
  }
  assert.equal(digest(canonical(scene.resources)), scene.payloadSHA256)
  if (trial.payloadSHA256 !== undefined) assert.equal(trial.payloadSHA256, scene.payloadSHA256)
  const resources = new Map(scene.resources.map(row => [row.routeSHA256, row]))
  assert.ok(resources.size && resources.size === scene.resources.length)
  if (streaming) verifyStreamSource(scene.source, scene.resources[0])
  const entryHash = scene.resources[0].routeSHA256
  const api = ['react-tooltip','vue-hydration'].includes(trial.scene)
  const actionModule = api ? digest('GET /' + scene.source.fixture + '/action.mjs') : null
  const detail = trial.scene === 'plain-mpa' || streaming
  const native = trial.host === 'native'
  const warm = trial.cache === 'warm-primed'
  assert.equal(scene.resources.filter(row => row.method === 'POST').length, Number(api))
  assert.equal(trace.prime !== null, warm)
  assert.ok(Array.isArray(trace.requests) && trace.requests.length <= 256)
  const finish = ns(trace.finishNs, 'finish')
  const measured = ns(trace.measured.beginNs, 'begin')
  assert.ok(warm ? measured > 0n : measured === 0n)
  const all = new Set()
  for (const [order, row] of trace.requests.entries()) {
    assert.equal(row.order, order)
    assert.equal(typeof row.prime, 'boolean')
    assert.ok(warm || !row.prime)
    const target = resources.get(row.routeSHA256)
    assert.ok(target, 'Unrecorded request')
    assert.deepEqual(resource(row), target)
    assert.equal(row.status, 200)
    assert.ok(Number.isSafeInteger(row.bytes) && row.bytes > 0)
    assert.ok(['GET','POST'].includes(row.method))
    for (const hash of [row.sha256, row.headersSHA256, row.scheduleSHA256, row.routeSHA256]) assert.match(hash, /^[0-9a-f]{64}$/)
    const start = ns(row.requestNs, 'request')
    const first = ns(row.firstFlushNs, 'first byte')
    const end = ns(row.flushNs, 'last byte')
    assert.ok(Number.isSafeInteger(row.chunks) && row.chunks >= 1 && row.chunks <= 1024)
    assert.ok(Number.isSafeInteger(row.lastAtMs) && row.lastAtMs >= 0 && row.lastAtMs <= 3000)
    assert.ok(end >= start + BigInt(row.lastAtMs) * 1_000_000n, 'Premature delivery')
    assert.ok(start <= first && first <= end && (row.prime ? end <= measured : start >= measured) && end <= finish)
    assert.ok(!order || ns(trace.requests[order - 1].requestNs) <= start)
    if (native) assert.equal(row.method, 'POST', 'Native peer downloaded a document')
    if (row.method === 'POST' || row.routeSHA256 === actionModule || row.routeSHA256 === digest('GET /paths/ridge.html')) {
      assert.ok(!row.prime && start >= ns(trace.measured.bodyVisibleNs), 'Interaction before content')
    }
    all.add(row.routeSHA256)
  }
  // A warm in-process cache may satisfy subresources, never a missing input
  // that was not observed during either half. S06 documents are no-store.
  const required = scene.resources.filter(row => !native || row.method === 'POST')
  assert.deepEqual([...all].sort(), required.map(row => row.routeSHA256).sort(), 'Incomplete payload graph')
  for (const prime of warm ? [true, false] : [false]) {
    const phase = prime ? trace.prime : trace.measured
    const phaseRows = trace.requests.filter(row => row.prime === prime)
    const visible = ns(phase.bodyVisibleNs, 'body visible')
    assert.equal(ns(phase.beginNs), prime ? 0n : measured)
    assert.ok(visible >= ns(phase.beginNs) && visible <= (prime ? measured : finish))
    assert.equal(phase.postCount, Number(!prime && api))
    assert.equal(phaseRows.filter(row => row.method === 'POST').length, phase.postCount)
    if (api && !native && !prime) {
      const module = phaseRows.find(row => row.routeSHA256 === actionModule)
      const post = phaseRows.find(row => row.method === 'POST')
      assert.ok(module && post && ns(module.flushNs) <= ns(post.requestNs), 'Action before module delivery')
    }
    const entries = phaseRows.filter(row => row.routeSHA256 === entryHash)
    assert.equal(entries.length, Number(!native))
    if (native) {
      assert.equal(phase.firstChunkNs, null)
      assert.equal(phase.entryFlushedNs, null)
    } else {
      assert.equal(entries[0].firstFlushNs, phase.firstChunkNs)
      assert.equal(entries[0].flushNs, phase.entryFlushedNs)
      assert.ok(ns(phase.firstChunkNs) <= visible, 'Content declared visible before first body bytes')
    }
    if (!native && streaming) {
      const release = ns(phase.tailReleaseNs, 'gate release')
      assert.ok(ns(phase.firstChunkNs) < visible && visible < release && release < ns(phase.entryFlushedNs))
    } else assert.equal(phase.tailReleaseNs, null)
    if (detail) {
      const visits = phaseRows.filter(row => row.routeSHA256 === digest('GET /paths/ridge.html'))
      assert.equal(visits.length, Number(!native && !prime))
      if (visits.length) assert.ok(ns(visits[0].requestNs) >= ns(phase.entryFlushedNs))
    }
  }
  return { key: scene.key, index: trial.index, payloadSHA256: scene.payloadSHA256, requests: trace.requests.length }
}
