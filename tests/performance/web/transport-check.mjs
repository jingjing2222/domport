// Only launched by the opted-in Rust host test. This test spends no physical
// samples. The child never logs a PEM, URL, tape, guest nonce or request body.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { withReferenceBrowsers } from '../../harness/services.mjs'
import { exchange } from '../../sites/wordpress/gateway.mjs'
import { digest, inspect } from './visual.mjs'
import { installCalibration } from './calibration.mjs'
import { rehearseWeb, renewWebIdentity, verifyWebTrial, webKeys } from './index.mjs'

const root = dirname(fileURLToPath(import.meta.url))
const platform = process.env.DOMPORT_WEB_SCENE_OS ?? 'android'
const engine = platform === 'ios' ? 'webkit' : 'chromium'
const selected = process.env.DOMPORT_WEB_SCENE_WP === '1' ? webKeys : webKeys.slice(0, 4)
const out = mkdtempSync(join(tmpdir(), 'domport-web-host-'))
const viewport = { width: 393, height: 820, scale: 3 }
const sha = execFileSync('git', ['rev-parse','HEAD'], { cwd: root, encoding: 'utf8' }).trim()
const lines = createInterface({ input: process.stdin })
const replies = lines[Symbol.asyncIterator]()
async function invoke(request, expected = 0) {
  process.stdout.write(JSON.stringify(request) + '\n')
  const reply = JSON.parse((await replies.next()).value)
  assert.equal(reply.code, expected, reply.value.error ?? 'Web scene ABI status')
  return reply.value
}

let index = 0
function badReceipts(scene, trial, valid) {
  const reject = change => {
    const receipt = structuredClone(valid)
    change(receipt)
    assert.throws(() => verifyWebTrial(scene, trial, receipt))
  }
  reject(r => { r.index++ })
  reject(r => { r.complete = false })
  reject(r => { r.originSHA256 = '0'.repeat(64) })
  reject(r => { r.payloadSHA256 = '0'.repeat(64) })
  reject(r => { r.measured.bodyVisibleNs = null })
  reject(r => { r.apiDelayMs++ })
  for (const phase of ['prime', 'measured']) {
    if (valid[phase]?.firstChunkNs != null) reject(r => {
      r[phase].bodyVisibleNs = String(BigInt(r[phase].firstChunkNs) - 1n)
    })
  }
  if (valid.requests.length) {
    reject(r => { r.requests[0].bytes++ })
    reject(r => { r.requests[0].lastAtMs++ })
    reject(r => { r.requests[0].chunks++ })
    reject(r => { r.requests[0].method = 'DELETE' })
    reject(r => { r.requests[0].flushNs = '0' })
    reject(r => { r.requests[0].scheduleSHA256 = '0'.repeat(64) })
    reject(r => { r.requests[0].headersSHA256 = '0'.repeat(64) })
    reject(r => { r.requests[0].routeSHA256 = '0'.repeat(64) })
    reject(r => { r.requests[0].status = 304 })
    reject(r => { r.requests.pop() })
  }
  if (valid.measured.tailReleaseNs) reject(r => { r.measured.tailReleaseNs = r.measured.bodyVisibleNs })
  if (valid.prime) reject(r => { r.prime = null })
  if (valid.measured.postCount) reject(r => { r.measured.postCount++ })
}
function command(assets, scene, host, cache) {
  return { op: 'init', assets, sha, stage: 'integration', platform, trial: {
    index: ++index, cell: index, host, round: 0, warmup: true,
    scene: scene.scene, site: scene.site, cache, network: scene.network, hz: 60,
    payloadSHA256: scene.payloadSHA256,
  } }
}

// Real GETs and same-process navigation, without replacing a module, action
// or document. Browser trust exceptions are restricted to the captured origin.
// Use a second strict TLS client for positive and wrong-CA checks.
async function visit(browser, prepared, scene, expressions) {
  const start = command(prepared.assets, scene, 'webview', 'cold-reset')
  const { trial } = start
  const init = await invoke(start)
  const op = name => invoke({ op: name, index: trial.index })
  try {
    assert.equal(init.payloadSHA256, scene.payloadSHA256)
    assert.equal(init.key, scene.key)
    await invoke(start, -2)
    await invoke({ op: 'bodyVisible', index: trial.index + 1 }, -2)
    await invoke({ op: 'primeComplete', index: trial.index }, -2)
    await assert.rejects(exchange(init.url), { code: /CERT|UNABLE_TO_VERIFY/ })
    await invoke({ op: 'bodyVisible' }, -2)
    const visible = () => op('bodyVisible')
    const observations = []
    const observe = async (page, phase, reference) => {
      const captured = await page.evaluate(expressions[phase])
      assert.ok(captured, 'Unready calibration state in ' + phase)
      assert.deepEqual(captured.marker, reference.marker)
      assert.deepEqual(captured.tap, reference.tap)
      assert.deepEqual(captured.viewport, reference.viewport)
      assert.deepEqual(captured.items, scene.view[phase].items)
      assert.deepEqual(captured.content, scene.view[phase].content)
      assert.deepEqual(captured.fonts, scene.view.fonts)
      assert.equal(captured.documentScale, 1)
      assert.ok(captured.visualViewport.width > 0 && captured.visualViewport.height > 0)
      assert.ok(!JSON.stringify(captured).includes(init.origin))
      observations.push(phase)
    }
    const view = await inspect(browser, viewport, scene.scene, init.url, route => {
      assert.ok(new URL(route.request().url()).origin === init.origin)
      return route.continue()
    }, scene.scene === 'streaming' ? visible : undefined, visible, observe)
    assert.deepEqual(observations, Object.keys(expressions))
    assert.deepEqual(view.tap.rect, scene.view.tap.rect)
    assert.equal(view.after.marker.text, scene.view.after.marker.text)
    await invoke({ op: 'bodyVisible' }, -2)
  } finally {
    const trace = await op('finish')
    assert.ok(trace.complete, trace.error)
    verifyWebTrial(scene, trial, trace, prepared.identity)
    badReceipts(scene, trial, trace)
  }
}

// Native controls use prepared views, including a preload pass with no input.
// An actual asynchronous POST is still required on the two framework scenes.
async function control(prepared, scene) {
  const start = command(prepared.assets, scene, 'native', 'warm-primed')
  const { trial } = start
  const init = await invoke(start)
  const op = name => invoke({ op: name, index: trial.index })
  try {
    await invoke({ op: 'primeComplete' }, -2)
    await op('bodyVisible')
    await op('primeComplete')
    await op('bodyVisible')
    if (init.actionURL) {
      const response = await exchange(init.actionURL, init.ca, { method: 'POST', headers: {
        'content-type':'text/plain', 'content-length':'1',
      } }, Buffer.from('1'))
      assert.equal(response.status, 200)
      assert.equal(response.body.toString(), '1')
    }
  } finally {
    const trace = await op('finish')
    verifyWebTrial(scene, trial, trace, prepared.identity)
    badReceipts(scene, trial, trace)
  }
}

async function failClosed(prepared) {
  const scene = prepared.scenes['plain-mpa']
  const start = command(prepared.assets, scene, 'webview', 'warm-primed')
  await invoke({ ...start, sha: '0'.repeat(40) }, -2)
  await invoke({ ...start, trial: { ...start.trial, network: 'offline' } }, -2)
  const path = join(prepared.assets, 'blobs', scene.resources[0].sha256)
  const bytes = readFileSync(path)
  writeFileSync(path, Buffer.concat([bytes, Buffer.from('!')]))
  await invoke(start, -2)
  writeFileSync(path, bytes)
  const init = await invoke(start)
  await assert.rejects(exchange(init.origin + '/unexpected', init.ca), { code: /ECONNRESET|EPIPE/ })
  assert.equal((await invoke({ op: 'finish' })).complete, false)
  await invoke({ op: 'finish' }, -2)
}

let prepared
try {
  prepared = await rehearseWeb({ out, sha, stage: 'integration', platform, viewport }, selected)
  const report = readFileSync(join(out, 'web-rehearsal.json'), 'utf8')
  assert.ok(!/PRIVATE KEY|BEGIN CERTIFICATE|restNonce|ajaxNonce|wpnonce|set-cookie|[?&]ver=/i.test(report))
  const recipes = installCalibration(prepared)
  const expressions = JSON.parse(readFileSync(join(prepared.assets, 'calibration.json')))
  for (const [key, script] of Object.entries(expressions)) {
    for (const [phase, source] of Object.entries(script)) {
      assert.equal(digest(source), recipes[key][phase])
      assert.ok(!/PRIVATE KEY|BEGIN CERTIFICATE|restNonce|ajaxNonce|wpnonce|set-cookie/i.test(source))
    }
  }
  await withReferenceBrowsers(async (browser, name) => {
    if (name !== engine) return
    for (const key of selected) {
      const scene = prepared.scenes[key]
      await visit(browser, prepared, scene, expressions[key])
      await control(prepared, scene)
      console.error('Validated real TLS and altered traces for', key, name)
    }
  })
  const fresh = renewWebIdentity(prepared)
  try {
    assert.deepEqual(fresh.scenes, prepared.scenes)
    assert.ok(!existsSync(join(fresh.assets, 'calibration.json')))
    assert.notEqual(fresh.identity.caSHA256, prepared.identity.caSHA256)
    assert.notEqual(fresh.identity.leafSHA256, prepared.identity.leafSHA256)
    const scene = prepared.scenes['plain-mpa']
    const start = command(fresh.assets, scene, 'webview', 'warm-primed')
    const init = await invoke(start)
    try {
      await assert.rejects(exchange(init.url, readFileSync(join(prepared.assets, 'ca.pem'))),
        { code: /CERT|UNABLE_TO_VERIFY/ })
      for (const prime of [true, false]) {
        await invoke({ op: 'bodyVisible', index: start.trial.index }, -2)
        const response = await exchange(init.url, init.ca)
        assert.equal(response.status, 200)
        await invoke({ op: 'bodyVisible' })
        if (prime) await invoke({ op: 'primeComplete' })
        else assert.equal((await exchange(init.origin + '/paths/ridge.html', init.ca)).status, 200)
      }
    } finally {
      const trace = await invoke({ op: 'finish' })
      verifyWebTrial(scene, start.trial, trace, fresh.identity)
      assert.throws(() => verifyWebTrial(scene, start.trial, trace, prepared.identity))
      badReceipts(scene, start.trial, trace)
    }
  } finally {
    fresh.dispose()
    assert.ok(!existsSync(fresh.assets))
    assert.ok(existsSync(prepared.assets))
  }
  await failClosed(prepared)
} finally {
  lines.close()
  process.stdin.destroy()
  prepared?.dispose()
  if (prepared) assert.ok(!existsSync(prepared.assets))
  rmSync(out, { force: true, recursive: true })
}
