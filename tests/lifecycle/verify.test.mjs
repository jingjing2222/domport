import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { verifyAndroidProgress, verifyIOSTaps, verifyLifecycle, verifyLifecycleArchive } from './verify.mjs'

// Deliberately independent of the phase list and time checks in the verifier.
// A queued back/forward operation produces a second presentation on Android.
function fixture(platform) {
  const android = platform === 'android'
  const frames = [
    ['Before EOF', 1, 2, 1],
    ['Interactive', 1, 3, 1],
    ['Ready', 1, 4, 2],
    ['Styled first', 2, 1, 1],
    ['Restored', 3, 5, 2],
    ...(android ? [['Returned', 5, 6, 2]] : [])
  ].map(([phase, generation, revision, images], i) => ({
    phase, generation, revision, images, created: [8, 10, 10, 2, 10, 10][i],
    presentationRevision: [2, 2, 2, 1, 5, 6][i], presentationNs: String(1000 * generation),
    width: i === 3 ? 123 : 208, height: i === 3 ? 63 : 64,
    viewports: i === 3 ? 0 : 2, sameViewports: i >= 2 && i !== 3,
    completeRequest: i < 2 ? 0 : generation, queuedGeneration: i === 5 ? generation : 0,
    ...(android ? { advance: i < 2 ? 27 : 75, emAdvance: i < 2 ? 28 : 76, density: 2.625 }
      : { font: i < 2 ? 'TimesNewRomanPSMT' : 'DomportTestSquare' })
  }))
  const log = [
    'request /article', 'request /early.png', 'end /early.png', 'request /square.woff2',
    'request /hero.png', 'request /delayed.js', 'request /continue', 'open tail',
    'end /article', 'request /finish', 'open async', 'end /square.woff2', 'end /hero.png',
    'end /delayed.js', 'request /blocked', 'end /blocked', 'request /parsed.png',
    'request /held.css', 'styles blocked', 'end /held.css',
    ...(android ? ['request /bounce', 'end /bounce'] : [])
  ].map((name, i) => ({ name, ms: i * 5 + (i >= 19 ? 1800 : 0) }))
  return { frames, log }
}

function reject(change, platform = 'android') {
  const { frames, log } = fixture(platform)
  change(frames, log)
  assert.throws(() => verifyLifecycle(platform, frames, log), { code: 'ERR_ASSERTION' })
}

test('requires one focused Android Activity with an append-only sequence before tapping', () => {
  const { frames } = fixture('android')
  const one = { session: 'ba3b7030-94a6-4f7e-9bac-f9afb0307021', focused: true, error: null, frames: frames.slice(0, 1) }
  const two = { ...one, frames: frames.slice(0, 2) }
  assert.equal(verifyAndroidProgress(null, one, 0), true)
  assert.equal(verifyAndroidProgress(one, one, 1), false)
  assert.equal(verifyAndroidProgress(one, { ...two, focused: false }, 1), false)
  assert.equal(verifyAndroidProgress(one, two, 1), true)
  for (const override of [
    { session: 'ba3b7030-94a6-4f7e-9bac-f9afb0307022' }, { focused: 1 }, { error: 'interrupted' },
    { frames: [] }, { frames: [{ ...frames[0], tapX: 9 }, frames[1]] },
    { frames: frames.slice(0, 3) }, { frames: [frames[0], frames[2]] }
  ]) {
    assert.throws(() => verifyAndroidProgress(one, { ...two, ...override }, 1), { code: 'ERR_ASSERTION' })
  }
  assert.throws(() => verifyAndroidProgress(null, { ...one, session: '' }, 0), { code: 'ERR_ASSERTION' })
})

test('accepts only the complete platform-specific lifecycle', () => {
  for (const platform of ['android', 'ios']) {
    const { frames, log } = fixture(platform)
    assert.deepEqual(verifyLifecycle(platform, frames, log), {
      frames, streamHeldMs: 40, stylesheetHeldMs: 1805, trace: 'http.json'
    })
    reject(rows => { rows[3].phase = 'Restored' }, platform)
  }
  reject(rows => { rows.pop() })
  reject(rows => { rows.push(fixture('android').frames.at(-1)) }, 'ios')
})

test('requires the queued return to preserve the original views and complete a new request', () => {
  for (const [key, value] of Object.entries({
    queuedGeneration: 3, generation: 4, revision: 5, completeRequest: 3,
    created: 11, images: 1, viewports: 1, sameViewports: false, width: 165,
    advance: 70, emAdvance: 75
  })) reject(rows => { rows[5][key] = value })
  // If only generation changes, the queue comparison also rejects the
  // sample. Keep all IDs internally consistent to test the actual traversal.
  reject(rows => Object.assign(rows[5], {
    generation: 4, queuedGeneration: 4, completeRequest: 4, presentationNs: '4000'
  }))
})

test('validates presentation identity and the restored resource set on both platforms', () => {
  for (const platform of ['android', 'ios']) {
    for (const [key, value] of Object.entries({
      generation: 8, created: 13, viewports: 1, sameViewports: false, completeRequest: 0, revision: 4,
      presentationRevision: 6, presentationNs: '2000', images: 1, width: 207
    })) reject(rows => { rows[4][key] = value }, platform)
    reject(rows => { rows[2].presentationNs = '1001' }, platform)
    reject(rows => { rows[2].presentationRevision = 3 }, platform)
    reject(rows => { rows[3].height = 61 }, platform)
    reject(rows => { rows[2].viewports = 3 }, platform)
  }
  reject(rows => { rows[4].font = 'TimesNewRomanPSMT' }, 'ios')
  reject(rows => { rows[4].advance = 76 })
})

test('rejects a missing or premature return request and mistimed load blockers', () => {
  reject((_, log) => { log.pop() })
  reject((_, log) => { log.at(-2).ms = log.at(-3).ms })
  reject((_, log) => { log.at(-1).ms = 0 })
  reject((_, log) => { log.push({ ...log.at(-2) }) })
  reject((_, log) => { log[19].ms = log[18].ms + 1699 })
  reject((_, log) => { log[5].ms = log[7].ms })
  reject((_, log) => { log[13].ms = log[10].ms })
  reject((_, log) => { log.push({ name: 'error timeout', ms: 2200 }) })
  reject((_, log) => { log.push({ name: 'request /bounce', ms: 2200 }) }, 'ios')
})

function taps(frames) {
  return frames.slice(0, -1).flatMap(({ phase, generation, revision }, i) => {
    const tap = { surface: 7, view: 5, generation, revision, ns: String(1100 + i * 500), x: 30, y: 40 }
    return [{ ...tap, phase, stage: 'recognized', hit: true, inside: true }, { ...tap, stage: 'delivered' }]
  })
}

function androidReceipts(data) {
  data.session = 'ba3b7030-94a6-4f7e-9bac-f9afb0307021'
  data.sha = '3'.repeat(40)
  return { samples: data.frames.map((_, i) => ({
    sha: data.sha, session: data.session, focused: true, error: null,
    frames: structuredClone(data.frames.slice(0, i + 1))
  })) }
}

test('binds all focused Android receipts to the build and final native history', () => {
  const { frames, log } = fixture('android')
  const data = { platform: 'android', ...verifyLifecycle('android', frames, log) }
  const rejectArchive = change => {
    const copy = structuredClone(data)
    const native = androidReceipts(copy)
    change(native.samples, copy)
    assert.throws(() => verifyLifecycleArchive('android', copy, log, native), { code: 'ERR_ASSERTION' })
  }
  rejectArchive(rows => rows.push(...rows.slice(-1)))
  rejectArchive(rows => { rows[2].sha = '4'.repeat(40) })
  rejectArchive((_, copy) => { copy.session = 'aa3b7030-94a6-4f7e-9bac-f9afb0307021' })
  rejectArchive((_, copy) => { copy.frames[0].width = 208.125 })
  rejectArchive(rows => { rows[3].focused = false })
  rejectArchive(rows => { rows[1].frames[0].width = 208.125 })
})

test('binds each archive to its device and both measured HTTP delays', () => {
  for (const platform of ['android', 'ios']) {
    const { frames, log } = fixture(platform)
    const data = { platform, ...verifyLifecycle(platform, frames, log) }
    const native = platform === 'ios' ? { frames: structuredClone(frames), input: taps(frames) } : androidReceipts(data)
    if (platform === 'ios') data.input = structuredClone(native.input)
    verifyLifecycleArchive(platform, data, log, native)
    for (const replacement of [
      { platform: 'other' }, { trace: 'another.json' }, { streamHeldMs: 1 }, { stylesheetHeldMs: 1806 }
    ]) {
      assert.throws(() => verifyLifecycleArchive(platform, { ...data, ...replacement }, log, native),
        { code: 'ERR_ASSERTION' })
    }
  }
})

test('binds archived iOS frames and taps to the unedited app receipts', () => {
  const { frames, log } = fixture('ios')
  const data = { platform: 'ios', ...verifyLifecycle('ios', frames, log), input: taps(frames) }
  function rejectReceipt(change) {
    const copy = structuredClone(data)
    const native = structuredClone({ frames, input: data.input })
    change(native, copy)
    assert.throws(() => verifyLifecycleArchive('ios', copy, log, native), { code: 'ERR_ASSERTION' })
  }
  rejectReceipt(native => { native.frames[0].width = 208.25 })
  rejectReceipt(native => { native.input[0].x = native.input[1].x = 31 })
  rejectReceipt((native, copy) => { native.input[1].view = copy.input[1].view = 9 })
  rejectReceipt((native, copy) => { delete native.input; delete copy.input })
})

test('pairs all four UIKit hits with document deliveries and presented phases', () => {
  const { frames } = fixture('ios')
  const input = taps(frames)
  verifyIOSTaps(frames, input)
  function rejectTap(change) {
    const copy = structuredClone(input)
    change(copy)
    assert.throws(() => verifyIOSTaps(frames, copy), { code: 'ERR_ASSERTION' })
  }
  rejectTap(rows => rows.pop())
  rejectTap(rows => rows.push(...input.slice(-2)))
  rejectTap(rows => { rows[1].stage = 'stale' })
  rejectTap(rows => { rows[3].view = 6 })
  rejectTap(rows => { rows[5].ns = '2101' })
  rejectTap(rows => { rows[0].phase = 'Ready' })
  rejectTap(rows => { rows[0].stage = 'delivered' })
  rejectTap(rows => { rows[2].inside = false })
  rejectTap(rows => { rows[2].hit = false })
  for (const [key, value] of Object.entries({
    generation: 2, revision: 2, surface: 8, ns: '1100', view: 1, x: NaN, y: null
  })) rejectTap(rows => { rows[2][key] = rows[3][key] = value })
  rejectTap(rows => { rows[0].revision = rows[1].revision = 3 })
  rejectTap(rows => { rows[0].ns = rows[1].ns = '995' })
})

// Execute the script served inline by the TLS fixture. Server writes and
// client-side response consumption can complete in different orders.
test('history navigation waits for load and both control response bodies', async () => {
  const source = readFileSync(new URL('./article.js', import.meta.url), 'utf8')
  async function exercise(order, badPath, fault) {
    const handlers = {}, requests = [], navigations = []
    const addEventListener = (name, callback) => { handlers[name] = callback }
    const button = { addEventListener }
    const document = {
      addEventListener, readyState: 'loading', body: { appendChild() {} },
      getElementById: id => id === 'advance' ? button : document.readyState !== 'loading'
    }
    const runAsync = runInNewContext(source + '\n;() => log.push("async")', {
      addEventListener, document, Image: class {}, location: { assign: url => navigations.push(url) },
      fetch(path) {
        const headers = Promise.withResolvers(), body = Promise.withResolvers()
        requests.push({ path, headers, body })
        return headers.promise
      }
    })
    const tap = (isTrusted = true) => handlers.click({ isTrusted })
    tap(false)
    assert.equal(requests.length, 0)
    tap()
    document.readyState = 'interactive'
    handlers.DOMContentLoaded()
    tap()
    assert.deepEqual(requests.map(r => r.path), ['/continue', '/finish'])
    for (const { path, headers, body } of requests) {
      headers.resolve({ ok: path !== badPath || fault !== 'status', text: () => body.promise })
    }
    for (const step of order) {
      if (step === 'L') {
        runAsync()
        document.readyState = 'complete'
        handlers.load()
      } else {
        const { path, body } = requests[Number(step)]
        if (path === badPath && fault === 'abort') body.reject(new Error('body interrupted'))
        else body.resolve(path === badPath && fault === 'body' ? 'wrong' : 'ok')
      }
      await new Promise(setImmediate)
      if (step !== order.at(-1)) {
        assert.equal(button.textContent, 'Interactive', order)
        tap()
        assert.equal(requests.length, 2)
      }
    }
    assert.equal(button.textContent, badPath ? 'Incorrect load' : 'Ready')
    tap(false)
    assert.deepEqual(navigations, [])
    tap()
    assert.deepEqual(navigations, badPath ? [] : ['/blocked'])
  }
  for (const order of ['L01', 'L10', '01L', '0L1', '10L', '1L0']) await exercise(order)
  for (const path of ['/continue', '/finish']) {
    for (const fault of ['status', 'body', 'abort']) await exercise('L10', path, fault)
  }
})
