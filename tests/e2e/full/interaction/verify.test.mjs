import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { runners } from '../../../harness/evidence.mjs'
import { fixtures, plan, source, sha256 } from './assets.mjs'
import { checkFocus, emulatorSerial, keycaps, verifyGboard, verifyGboardEvents, verifyGboardSteps } from './gboard.mjs'
import { interaction } from './index.mjs'
import { verify, verifyScroll, verifyScrollTurns, verifyAndroidFrames, verifyAndroidFocus, verifyAndroidHandoffs, verifyHaptics, verifyKeyboard, verifyReader, verifyReplacementEvents, verifySimulator, verifySimulatorCapture } from './verify.mjs'

test('staged fixtures include the unmodified haptic entry and linked React renderer', () => {
  const files = fixtures()
  assert.equal(files.feedback, source('examples/web/assets/extensions/app.js'))
  assert.equal(files.requirements, source('examples/web/assets/extensions/domport.requires.json'))
  assert(files.scroll.startsWith(source('tests/scroll/assets/fixture.js')))
  assert.equal(files.reader, source('tests/accessibility/assets/fixture.js'))
  assert(files.react.includes('19.3.1') && files.react.includes('react.dev/errors/'))
  assert(!files.plain.includes('react.dev/errors/'))
  assert.notEqual(files.plain, files.react)
  assert.deepEqual(files, fixtures())
})

test('device absent is unexecuted and cannot create a primary proof', async () => {
  delete process.env.DOMPORT_PHYSICAL_RUN
  for (const platform of ['ios', 'android']) {
    const out = mkdtempSync(join(tmpdir(), 'interaction-negative-'))
    try {
      const cell = await interaction({ out, sha: 'c'.repeat(40), platform, stage: 'w13' })
      assert.equal(cell.status, 'UNEXECUTED')
      const result = JSON.parse(readFileSync(join(out, cell.evidence)))
      assert.equal(result.executed, false)
      assert.equal(result.physicalObservation, 'NOT RUN')
      assert.throws(() => readFileSync(join(out, 'interaction/proof.json')), { code: 'ENOENT' })
    } finally { rmSync(out, { recursive: true, force: true }) }
  }
})

test('no cancelled, stale or automated capture is promoted', () => {
  const expected = plan('a'.repeat(40), 'physical')
  const raw = { ...expected, reason: 'cancelled', rows: [] }
  assert.throws(() => verify(raw, expected, 'ios'), /complete/)
  for (const changed of [{ nonce: 'wrong' }, { appId: 'wrong' }, { mode: 'rehearsal' },
    { sha: 'b'.repeat(40) }, { digest: 'wrong' }]) {
    assert.throws(() => verify({ ...raw, ...changed, reason: 'complete' }, expected, 'android'), { code: 'ERR_ASSERTION' })
  }
})

test('automatic Android input requires explicit device opt-in and stays outside release stages', async () => {
  delete process.env.DOMPORT_PHYSICAL_RUN
  const out = mkdtempSync(join(tmpdir(), 'interaction-automatic-'))
  const request = { out, sha: 'd'.repeat(40), platform: 'android', stage: 'w13', mode: 'handset-auto' }
  try {
    await assert.rejects(interaction({ ...request, platform: 'ios' }), /limited to W13/)
    await assert.rejects(interaction({ ...request, stage: 'candidate' }), /limited to W13/)
    const cell = await interaction(request)
    assert.equal(cell.status, 'UNEXECUTED')
    const status = JSON.parse(readFileSync(join(out, cell.evidence)))
    assert.equal(status.physicalObservation, 'NOT RUN')
    assert.equal(status.automation, undefined)
    assert.throws(() => readFileSync(join(out, 'interaction/proof.json')), { code: 'ENOENT' })
  } finally { rmSync(out, { recursive: true, force: true }) }
})

test('automatic input rejects every human claim and the wrong device record', () => {
  for (const mode of ['android-auto', 'handset-auto']) {
    const expected = plan('b'.repeat(40), mode)
    const raw = { ...expected, reason: 'automated', rows: [], build: 'unknown', model: 'unknown' }
    for (const name of ['confirmed', 'perceived', 'execution-complete']) {
      let readBuild = false, reason
      try {
        verify({ ...raw, rows: [{ name }], get build() { readBuild = true; return raw.build } }, expected, 'android')
      } catch (error) {
        if (!(error instanceof assert.AssertionError)) throw error
        reason = error.message
      }
      // A later build mismatch must not hide acceptance of a human claim.
      assert.equal(readBuild, false, 'Human claim reached Android build validation')
      assert.equal(reason, 'Automated captures cannot include operator confirmation')
    }
    assert.throws(() => verify(raw, expected, 'android'), /unknown/)
    assert.throws(() => verify({ ...raw, reason: 'complete' }, expected, 'android'), /automated/)
    assert.throws(() => verify(raw, { ...expected, mode: 'physical' }, 'android'), /mode/)
  }
})

test('automatic iOS interaction cannot run on a handset or in a release stage', async () => {
  const out = mkdtempSync(join(tmpdir(), 'interaction-simulator-'))
  const request = { out, sha: 'd'.repeat(40), platform: 'ios', stage: 'w13', mode: 'simulator-auto' }
  try {
    for (const stage of ['candidate', 'main']) {
      await assert.rejects(interaction({ ...request, stage }), /limited to W13/)
    }
    await assert.rejects(interaction({ ...request, platform: 'android' }), /limited to W13/)
    const build = 'Version ' + runners.ios.simulator.os + ' (Build ' + runners.ios.simulator.build + ')'
    const capture = { simulated: true, build }
    verifySimulatorCapture(capture)
    verifySimulatorCapture({ ...capture, build: '버전 ' + runners.ios.simulator.os + ' (빌드 ' + runners.ios.simulator.build + ')' })
    assert.throws(() => verifySimulatorCapture({ ...capture, simulated: false }), /Expected an iOS simulator/)
    for (const wrong of [build.slice(0,-1)+'0)', build.replace(' ' + runners.ios.simulator.build, ' X' + runners.ios.simulator.build),
                         [build], [runners.ios.simulator.build], null, undefined, 'wrong'])
      assert.throws(() => verifySimulatorCapture({ ...capture, build: wrong }), /Unexpected simulator build/)
    const raw = { ...plan(request.sha, request.mode), reason: 'automated', rows: [], simulated: false, build }
    assert.throws(() => verify(raw, raw, 'ios'), /Expected an iOS simulator/)
    const simulated = { ...raw, simulated: true, build: 'wrong' }
    assert.throws(() => verify(simulated, raw, 'ios'), /Unexpected simulator build/)
    assert.throws(() => verify(simulated, raw, 'android'), { code: 'ERR_ASSERTION' })
    for (const name of ['confirmed', 'perceived', 'execution-complete']) {
      let readSimulator=false, reason
      try {
        verify({ ...simulated, rows: [{ name }], get simulated() { readSimulator=true; return true } }, raw, 'ios')
      } catch (error) {
        if (!(error instanceof assert.AssertionError)) throw error
        reason=error.message
      }
      assert.equal(readSimulator,false,'Human claim reached simulator validation')
      assert.equal(reason,'Automated captures cannot include operator confirmation')
    }
  } finally { rmSync(out, { recursive: true, force: true }) }
})

test('simulator interaction binds the XCUITest, exact device, build, plan and native trace', () => {
  const p = plan('4'.repeat(40), 'simulator-auto')
  const bytes = Buffer.from('schema check')
  const pin = runners.ios.simulator
  const device = { platform: 'iOS Simulator', architecture: 'arm64', osVersion: pin.os,
    osBuildNumber: pin.build, modelName: pin.model }
  const report = { platform: 'ios', stage: 'w13', binary: 'a'.repeat(64), trace: sha256(bytes),
    nonce: p.nonce, sha: p.sha, digest: p.digest, suite: { names: ['testSimulatorInteraction()'], device } }
  verifySimulator(report, p, bytes)
  const keyboard = { ...p, mode: 'simulator-keyboard' }
  const realKeys = { ...report, suite: { device, names: ['testSimulatorKeyboard()'] } }
  verifySimulator(realKeys, keyboard, bytes)
  assert.throws(() => verifySimulator(report, keyboard, bytes))
  assert.throws(() => verifySimulator(realKeys, p, bytes))
  for (const change of [
    d => { d.stage = 'candidate' }, d => { d.sha = '5'.repeat(40) },
    d => { d.digest = 'b'.repeat(64) }, d => { d.nonce = 'stale' }, d => { d.binary = '' },
    d => { d.suite.names = [] }, d => { d.suite.names.push('another()') },
    d => { d.suite.device.platform = 'iOS' }, d => { d.suite.device.architecture = 'x86_64' },
    d => { d.suite.device.modelName = 'other' }, d => { d.suite.device.osBuildNumber = 'different' }
  ]) {
    const changed = structuredClone(report)
    change(changed)
    assert.throws(() => verifySimulator(changed, p, bytes), { code: 'ERR_ASSERTION' })
  }
  assert.throws(() => verifySimulator(report, p, Buffer.from('changed')), /capture changed/)
})

test('Korean software keys must produce three independent ordered compositions before confirmation', () => {
  const rows = [['plain','baseline'], ['plain','document'], ['react','document']].flatMap(([phase,target]) => [
    ...[1,2,3,4].map(value => ({ phase, name: 'keyboard', data: { target, value,
      selection: value === 4 ? [2,2] : [1,1], marked: [-1,-1] } })),
    { phase, name: 'software-keyboard', data: { target, value: 4, language: 'ko' } }
  ])
  verifyKeyboard(rows)
  for (const change of [
    r => { r[4].data.language = 'en' }, r => { r[9].data.target = 'baseline' },
    r => { r[14].phase = 'plain' }, r => { r[14].data.value = 3 },
    r => { r[0].data.marked = [0,1] }, r => { r[7].data.selection = [0,0] },
    r => { r[2].data.value = 2 }, r => { r[11].phase = 'plain' },
    r => { r.splice(9,1) }, r => { r.splice(12,0,r.pop()) }
  ]) {
    const changed = structuredClone(rows)
    change(changed)
    assert.throws(() => verifyKeyboard(changed), { code: 'ERR_ASSERTION' })
  }
})

test('software keyboard replacements bind cursor offsets, trusted events, and absence of composition', () => {
  const edits = [
    ['focus',1,0,0,0,'',false,false],
    ['beforeinput',1,0,0,0,'insertText',false,true], ['input',1,1,1,1,'insertText',false,true],
    ['beforeinput',1,1,1,1,'insertText',false,true], ['input',1,2,1,1,'insertText',false,true],
    ['beforeinput',1,2,1,1,'insertText',false,true], ['input',1,3,1,1,'insertText',false,true],
    ['beforeinput',1,3,1,1,'insertText',false,true], ['input',1,4,2,2,'insertText',false,true],
    ['blur',1,4,2,2,'',false,false]
  ]
  verifyReplacementEvents(edits)
  for (const change of [
    e => { e[7][2] = 2 }, e => { e[3][3] = 0 }, e => { e[2][7] = false },
    e => { e[8][5] = 'insertCompositionText' }, e => e.splice(4,1),
    e => { e[9][0] = 'compositionstart' }, e => { e[9][6] = true }
  ]) {
    const records = structuredClone(edits)
    change(records)
    assert.throws(() => verifyReplacementEvents(records), {code:'ERR_ASSERTION'})
  }
})

test('Gboard taps require a disposable emulator and the exact foreground app', async () => {
  const pkg = 'dev.domport.interaction.r' + '1'.repeat(32)
  const focus = 'mCurrentFocus=Window{a32d u0 ' + pkg + '/dev.domport.example.MainActivity}'
  checkFocus(focus, pkg)
  for (const name of [focus.replace(pkg, pkg + 'a'), focus.replace('u0', 'u10'),
    focus.replace('MainActivity', 'Settings'), 'mCurrentFocus=null', focus + '\nother']) {
    assert.throws(() => checkFocus(name, pkg))
  }
  assert.equal(emulatorSerial('emulator-5596'), 'emulator-5596')
  for (const serial of ['R3XXXXXXXXX', undefined, 'emulator-5:5555', 'localhost:5555', '']) {
    assert.throws(() => emulatorSerial(serial))
  }
  const request = { out: tmpdir(), sha: '3'.repeat(40), mode: 'android-keyboard', platform: 'android', stage: 'w13' }
  await assert.rejects(interaction({ ...request, platform: 'ios' }), /limited to W13/)
  await assert.rejects(interaction({ ...request, stage: 'candidate' }), /limited to W13/)
})

const gboardRows = () => [['plain','baseline'], ['plain','document'], ['react','document']].flatMap(
  ([phase, target]) => [0, 1, 2, 3, 4].map(value => {
    const end = [0, 1, 1, 1, 2][value]
    return { phase, name: 'ime-step', data: {
      target, value, active: true, shown: true, language: 'ko-KR', subtype: -1906255757,
      ime: 'com.google.android.inputmethod.latin/com.android.inputmethod.latin.LatinIME',
      selection: [end, end], marked: value ? [0, end] : [-1, -1]
    } }
  }))

test('Gboard raster inspection reads only the fixed RGBA keycaps', () => {
  const pixels = Buffer.alloc(16 + 1080 * 2424 * 4, 255)
  pixels.writeUInt32LE(1080, 0)
  pixels.writeUInt32LE(2424, 4)
  pixels.writeUInt32LE(1, 8)
  const blank = sha256(Buffer.alloc(64 * 76))
  assert.deepEqual(keycaps(pixels), [blank, blank])
  pixels[16 + (1740 * 1080 + 379) * 4] = 0
  const first = keycaps(pixels)
  assert.notEqual(first[0], blank)
  assert.equal(first[1], blank)
  pixels[16 + (500 * 1080 + 379) * 4] = 0
  assert.deepEqual(keycaps(pixels), first)
  pixels[16 + (1893 * 1080 + 856) * 4] = 0
  assert.notEqual(keycaps(pixels)[1], blank)
  pixels.writeUInt32LE(2, 8)
  assert.throws(() => keycaps(pixels))
  assert.throws(() => keycaps(pixels.subarray(0, -1)))
})

test('Gboard integration checks every two-set transition and both composing syllables', () => {
  verifyGboardSteps(gboardRows())
  for (const change of [
    x => { x[6].data.language = 'en-US' }, x => { x[11].data.subtype = 1 },
    x => { x[4].data.marked = [1, 2] }, x => { x[8].data.selection = [0, 0] },
    x => { x[12].data.shown = false }, x => { x[4].data.active = false },
    x => { x[0].data.ime = 'fallback' }, x => { x[10].data.target = 'baseline' },
    x => { x[9].phase = 'react' }, x => { x[13].data.value = 2 }, x => x.splice(9, 1)
  ]) {
    const rows = gboardRows()
    change(rows)
    assert.throws(() => verifyGboardSteps(rows), { code: 'ERR_ASSERTION' })
  }
})

test('Gboard receipts bind each key and native log to a single application run', () => {
  const { scripts, ...base } = plan('4'.repeat(40), 'android-keyboard')
  const rows = gboardRows()
  const fingerprint = runners.android.avdImages[0].fingerprint
  const model = 'sdk_gphone64_arm64'
  const bytes = Buffer.from(JSON.stringify({ ...base, build: fingerprint, model, rows }))
  const device = { avd: 'domport-ime', fingerprint, model, width: 1080, height: 2424, density: 420,
    version: '15.1.08.726012951-preload-arm64-v8a', versionCode: 163542534 }
  const keys = rows.filter(row => row.data.value < 4).map(({ phase, data }, i) => ({
    before: { phase, data, nonce: base.nonce }, focused: base.appId, selected: -1906255757,
    point: i % 2 === 0 ? [379, 1740] : [856, 1893],
    keycaps: ['08b2ae9991ac45af5019cbeb7c0a4f45024b42629a735a06ba9b031f09ff2c30',
      '7e6a5c71ddfc0d32d854c775ebf3a4d50ac782baf0c2ecb83a3553773be80686']
  }))
  const driver = { ...base, device, keys, trace: sha256(bytes), binary: 'f'.repeat(64) }
  verifyGboard(driver, base, bytes)
  for (const change of [
    d => { d.keys[5].before.nonce = 'new' }, d => { d.keys[6].point = [856, 1893] },
    d => { d.keys[11].focused += 'a' }, d => { d.keys[9].before.data.selection = [2, 2] },
    d => { d.keys[10].keycaps.reverse() }, d => { d.keys[0].selected = 0 }, d => { d.device.width = 720 },
    d => { d.trace = '0'.repeat(64) }, d => { d.sha = '1'.repeat(40) }, d => d.keys.pop()
  ]) {
    const altered = structuredClone(driver)
    change(altered)
    assert.throws(() => verifyGboard(altered, base, bytes), { code: 'ERR_ASSERTION' })
  }
})

test('Gboard delivers four trusted DOM edits before ending composition', () => {
  const events = [['focus',1,0,0,0,'',false,false], ['compositionstart',1,0,0,0,'',false,true]]
  for (const [value, from, to] of [[0,0,1], [1,1,1], [2,1,1], [3,1,2]]) {
    events.push(['compositionupdate',1,value,from,from,'',false,true],
      ['beforeinput',1,value,from,from,'insertCompositionText',true,true],
      ['input',1,value + 1,to,to,'insertCompositionText',true,true])
  }
  events.push(['compositionend',1,4,2,2,'',false,true], ['blur',1,4,2,2,'',false,false])
  verifyGboardEvents(events)
  for (const edit of [
    x => { x[2][7] = false }, x => { x[10][3] = 0 }, x => { x[7][6] = false },
    x => { x[3][5] = 'insertText' }, x => x.splice(5,1), x => { x[15][0] = 'compositionstart' },
    x => { x[15][6] = true }
  ]) {
    const records = structuredClone(events)
    edit(records)
    assert.throws(() => verifyGboardEvents(records), { code: 'ERR_ASSERTION' })
  }
})

test('Android input waits for actual editor focus across a slow React mount', () => {
  const rows = [['plain','baseline'], ['plain','document'], ['react','document']].flatMap(([phase, target]) => [
    { phase, name: 'editor-ready', data: { target, focused: true, served: true, waitMs: phase === 'react' ? 625 : 0,
      value: 0, marked: [-1,-1], selection: [0,0] } },
    { phase, name: 'keyboard', data: { target, value: 1 } }
  ])
  verifyAndroidFocus(rows)
  for (const change of [
    x => { x[4].data.focused = false }, x => { x[4].data.served = false },
    x => { x[2].data.value = 1 }, x => x.splice(4,1),
    x => { x[0].data.waitMs = -1 }, x => { x[2].data.marked = [0,1] },
    x => { x[4].data.selection = [0,1] }, x => x.reverse(), x => x.splice(2,0,x.pop()),
    x => x.splice(2,0,{...x[4]})
  ]) {
    const altered = structuredClone(rows)
    change(altered)
    assert.throws(() => verifyAndroidFocus(altered), { code: 'ERR_ASSERTION' })
  }
})

const clockBase = 1n << 54n
const clock = t => String(clockBase + BigInt(t))
const turn = { time: clock(40), duration: '30' }
const sample = (name, t, data) => ({
  name, ns: clock(t), phase: 'scroll', surface: '71', generation: '3', main: true, data
})
const callback = (t, sync, y) => sample('choreographer', t, { vsyncNs: clock(sync), y })
const position = (t, y) => sample('frame', t, { y })

function redispatch() {
  const publication = (t, sequence, y, operation = 'drag') => sample('scroll', t, {
    operation, time: clock(t - 1), duration: '0', view: 2, sequence, y
  })
  return [callback(10, 9, 51), position(11, 51),
    publication(15, 34, 64), publication(18, 35, 77), publication(20, 33, 51, 'processed'),
    callback(24, 9, 77), position(25, 77)]
}

test('a changed Android redispatch needs the most recent native movement in the same session', () => {
  const rows = redispatch()
  assert.deepEqual(verifyAndroidFrames(rows, turn), { callbacks: 0, moving: [] })
  const other = structuredClone(rows)
  other.splice(4, 0, sample('scroll', 19, { operation: 'drag', view: 5, y: 123 }))
  assert.deepEqual(verifyAndroidFrames(other, turn), { callbacks: 0, moving: [] })
  for (const edit of [
    r => r.splice(2, 3), r => r.splice(3, 1), r => r[3].main = false,
    r => r[3].phase = 'reader', r => r[3].surface = '72', r => r[3].generation = '1',
    r => r[0].surface = '72', r => r[0].generation = '2',
    r => r[5].surface = '72', r => r[5].generation = '2', r => r[3].data.view = 5,
    r => r[3].data.duration = '1', r => r[3].data.operation = 'script',
    r => r[3].data.operation = 'processed', r => r[3].data.operation = 'processedEnd',
    r => { r[2].data.y = 77; r[3].data.y = 78 },
    r => r[3].data.time = clock(11), r => r[3].data.time = clock(19),
    r => r[3].data.time = '0' + clock(17), r => r[3].ns = clock(24),
    r => r[6].ns = clock(23), r => r[6].phase = 'reader'
  ]) {
    const altered = structuredClone(rows)
    edit(altered)
    assert.throws(() => verifyAndroidFrames(altered, turn), { code: 'ERR_ASSERTION' }, String(edit))
  }
})

test('a changed vsync group cannot enter or straddle the protected turn', () => {
  const rows = redispatch()
  rows[3].data.operation = 'momentum'
  rows[3].data.time = rows[3].ns
  const check = (start, duration) => verifyAndroidFrames(rows, { time: clock(start), duration: String(duration) })
  assert.deepEqual(check(1, 7), { callbacks: 0, moving: [] })
  assert.deepEqual(check(26, 6), { callbacks: 0, moving: [] })
  for (const window of [[1, 8], [1, 30], [14, 4], [25, 5], [24, 6]]) {
    assert.throws(() => check(...window), /overlaps the busy turn/)
  }
  rows.push(callback(41, 9, 77))
  assert.throws(() => verifyAndroidFrames(rows, turn), /overlaps the busy turn/)
})

test('each Android movement needs both callback and changed frame inside the busy window', () => {
  const rows = [callback(39, 37, 50), position(41, 50), callback(42, 37, 50),
    callback(44, 43, 67), position(45, 67), callback(50, 48, 85), position(50, 85),
    callback(55, 53, 93), position(56, 93), callback(69, 68, 99), position(70, 99)]
  assert.deepEqual(verifyAndroidFrames(rows, turn), { callbacks: 4, moving: [rows[4], rows[6], rows[8]] })
  assert.deepEqual(verifyAndroidFrames(rows.slice(3), turn), { callbacks: 4, moving: [rows[6], rows[8]] })
  // With a previous sample, the change at 39 is observable. Its frame at
  // 41 is still ineligible because the callback preceded the turn.
  const crossing = [callback(35, 34, 32), position(36, 32), ...rows]
  assert.deepEqual(verifyAndroidFrames(crossing, turn), { callbacks: 4, moving: [rows[4], rows[6], rows[8]] })
})

test('Android animation receipts distinguish stationary frames from missing callbacks', () => {
  const tick = (time, y) => ({ name: 'choreographer', phase: 'scroll', ns: String(time + 2),
    data: { vsyncNs: String(time), y } })
  const frame = (time, y) => ({ name: 'frame', phase: 'scroll', ns: String(time + 3), data: { y } })
  const rows = [tick(10, 0), frame(10, 0), tick(20, 0), tick(30, 7), frame(30, 7),
    tick(45, 7), tick(60, 8), frame(60, 8)]
  const busy = { time: '21', duration: '29' }
  assert.equal(verifyAndroidFrames(rows, busy).callbacks, 3)
  const redispatched = structuredClone(rows)
  redispatched.splice(3, 0, { ...tick(20, 0), ns: '28' })
  assert.equal(verifyAndroidFrames(redispatched, busy).callbacks, 3)
  for (const change of [
    x => { x[2].data.vsyncNs = '9' }, x => { x[2].data.vsyncNs = '23' },
    x => { x[3].data.vsyncNs = '20' },
    x => { x[3].phase = 'reader' }, x => { x[3].data.y = Infinity },
    x => x.splice(4, 1), x => x.splice(3, 1), x => x.splice(3, 0, frame(20, 0)),
    x => { x[4].data.y = 8 }, x => x.splice(1, 0, {name: 'scroll'}), x => x.splice(0)
  ]) {
    const altered = structuredClone(rows)
    change(altered)
    assert.throws(() => verifyAndroidFrames(altered, busy), { code: 'ERR_ASSERTION' })
  }
})

test('Android handoff accepts exactly one action on the current editor plan after the last edit', () => {
  const rows = ['plain', 'react'].flatMap((phase, i) => {
    const row = (name, data) => ({ phase, generation: String(i + 1), name, data })
    return [
      row('editor-plan', { revision: 1, sequence: 1 }),
      row('edit', { operation: 'submitted', view: i + 2, sequence: 11 }),
      row('edit', { operation: 'applied', view: i + 2, sequence: 11 }),
      row('editor-plan', { revision: 9, sequence: 20 }),
      row('mutation', { target: 'document', step: 6 }),
      row('editor-handoff', { accepted: true, revision: 9, sequence: 20, edit: 11 }),
      row('editor-action', { action: 2, revision: 9, sequence: 20, view: i + 3 }),
      row('script', { other: true })
    ]
  })
  verifyAndroidHandoffs(rows)
  for (const alter of [
    a => { a[5].data.accepted = false },
    a => { a[1].data.sequence = a[2].data.sequence = a[5].data.edit = 0 },
    a => { a[3].data.revision = a[5].data.revision = a[6].data.revision = 0 },
    a => { a[3].data.revision = a[5].data.revision = a[6].data.revision = 1.1 },
    a => { a[3].data.sequence = a[5].data.sequence = a[6].data.sequence = 0 },
    a => { a.splice(7, 0, structuredClone(a[7])) },
    a => { a.splice(0, 8) },
    a => { a[5].data.edit = 10 },
    a => { a[5].data.sequence = 1 },
    a => { a[5].data.revision = 8 },
    a => { a[4].data.step = 5 },
    a => { a[4].data.target = 'baseline' },
    a => { a[3].generation = '2' },
    a => { a.splice(6, 0, structuredClone(a[3])); a[3].generation = '2' },
    a => { a[3].data.sequence = a[5].data.sequence = '20' },
    a => { a[3].data.revision = a[5].data.revision = 0 },
    a => { a[2].data.view++ },
    a => { a[2].data.sequence-- },
    a => { a[1].data.sequence = a[2].data.sequence = a[5].data.edit = '11' },
    a => { a.splice(5, 0, structuredClone(a[5])) },
    a => { a.splice(2, 0, a.splice(1, 1)[0]) },
    a => { a.splice(4, 0, a.splice(2, 1)[0]) },
    a => { a.splice(7, 0, a.splice(5, 1)[0]) },
    a => { a.splice(13, 1) },
    a => { a.splice(3, 1) },
    a => { a.splice(4, 0, { ...a[3], data: { revision: 10, sequence: 21 } }) },
    a => { a.splice(3, 0, { ...a[1], data: { ...a[1].data, sequence: 12 } }) },
    a => { a.splice(15, 1) }
  ]) {
    const altered = structuredClone(rows)
    alter(altered)
    assert.throws(() => verifyAndroidHandoffs(altered), { code: 'ERR_ASSERTION' })
  }
})

test('Android handoff requires one dispatched focus on the textarea using its live install', () => {
  const rows = ['plain', 'react'].flatMap((phase, i) => {
    const row = (name, data) => ({ phase, generation: String(i + 1), name, data })
    return [
      row('edit', { operation: 'submitted', view: i + 2, sequence: 10 }),
      row('edit', { operation: 'applied', view: i + 2, sequence: 10 }),
      row('editor-plan', { revision: 4, sequence: 5 }),
      row('mutation', { target: 'document', step: 6 }),
      row('editor-handoff', { accepted: true, revision: 4, sequence: 5, edit: 10 }),
      row('editor-action', { action: 2, revision: 4, sequence: 5, view: i + 3 }),
      row('script', { other: true })
    ]
  })
  rejectChanges(verifyAndroidHandoffs, rows, [
    a => { a.splice(5, 1) },
    a => { a.splice(5, 0, structuredClone(a[5])) },
    a => { a[5].data.view-- },
    a => { a[12].data.view-- },
    a => { a[5].data.action = 1 },
    a => { a[5].data.sequence-- },
    a => { a[5].data.revision++ },
    a => { a[5].generation = '2' },
    a => { a.splice(5, 0, { ...a[2], generation: '2' }) },
    a => { a[5].data.sequence = 4; a.splice(5, 0, { ...a[2], data: { sequence: 4, revision: 4 } }) },
    a => { a[5].data.sequence = 5.1; a.splice(5, 0, { ...a[2], data: { sequence: 5.1, revision: 4 } }) },
    a => { a.splice(3, 0, a.splice(5, 1)[0]) },
    a => { a.splice(6, 0, a.splice(5, 1)[0]) },
    a => { a.splice(5, 0, { ...a[2], data: { sequence: 6, revision: 4 } }) },
    a => { a[5].data.revision = 6; a.splice(5, 0, { ...a[2], data: { sequence: 5, revision: 6 } }) },
    a => { a.splice(5, 0, { ...a[0], data: { ...a[0].data, sequence: 11 } }) },
    a => { a[0].data.view = a[1].data.view = 90 }
  ])
  // Both inline and queued dispatch are legal. A queued dispatch can use a
  // newer sequence for the same target and mount after editor publication.
  const inline = structuredClone(rows)
  inline.splice(4, 0, inline.splice(5, 1)[0])
  verifyAndroidHandoffs(inline)
  rows[5].data.sequence = 6
  rows.splice(5, 0, { ...rows[2], data: { sequence: 6, revision: 4 } })
  verifyAndroidHandoffs(rows)
})

function readerRows(service) {
  const screenReader = Boolean(service)
  const record = (name, data) => ({ name, data, phase: 'reader' })
  const action = (node, action) => record('access', { operation: 'action', node, action, screenReader })
  const hierarchy = stage => {
    const changed = stage !== 0
    const names = ['Reader list', 'Your name', changed ? 'Save again' : 'Save reader', 'Unavailable',
      'Reminders', 'Number of copies', 'Privacy', ['Waiting', 'Saved 7', 'Updated 2 7'][stage], '안녕 World שלום']
    const nodes = ['heading', 'editor', 'button', 'button', 'checkbox', 'slider', 'link', 'text', 'text']
      .map((role, i) => ({ role, name: names[i], frame: [0, 45*i, 80, 40] }))
    nodes[1].value7 = changed
    nodes[2].selected = changed
    nodes[3].disabled = true
    nodes[4].checked = changed
    nodes[5].value3 = true
    return record('hierarchy', { stage, revision: [1, 3, 6][stage], same: true, hasView: !changed,
      focused: changed ? 5 : 0, screenReader, nodes })
  }
  const rows = [hierarchy(0), action(4, 2), action(5, 1), hierarchy(1), action(5, 1), hierarchy(2)]
  if (service) rows.push(record('confirmed', { enabled: true, service }))
  return rows
}

function rejectChanges(check, rows, changes) {
  check(rows)
  for (const edit of changes) {
    const altered = structuredClone(rows)
    edit(altered)
    assert.throws(() => check(altered), { code: 'ERR_ASSERTION' })
  }
}

test('reader actions must precede the individual hierarchy updates they claim', () => {
  verifyReader(readerRows(), 'ios', false)
  for (const [platform, service] of [['ios', 'VoiceOver'], ['android', 'TalkBack']]) {
    const rows = readerRows(service)
    const check = data => verifyReader(platform === 'android'
      ? androidReader(structuredClone(data), Array(3).fill([1080, 1858])) : data, platform, true)
    rejectChanges(check, rows, [
      r => r.splice(1, 0, r.splice(2, 1)[0]), r => r.splice(3, 0, r.splice(4, 1)[0]),
      r => r.splice(4, 0, r.splice(5, 1)[0]), r => r.unshift(r.splice(1, 1)[0]),
      r => { r[1].phase = 'feedback' }, r => { r[4].phase = 'feedback' },
      r => { r[3].phase = 'scroll' }, r => { r[6].phase = 'feedback' },
      r => { r[4].data.screenReader = 'false' }, r => { r[0].data.screenReader = false },
      r => { r[3].data.revision = '3' }, r => { r[0].data.same = 'false' },
      r => { r[3].data.nodes[1].value7 = 1 }, r => { r[5].data.nodes[3].disabled = 'false' },
      r => { r[3].data.nodes[5].value3 = 1 }, r => r.splice(5, 0, r.pop()),
      r => r.pop(), r => { r[6].data.enabled = false }
    ])
    rows.splice(2, 0, { phase: 'reader', name: 'access', data: { operation: 'focus', node: 4 } })
    check(rows)
  }
})

function androidReader(rows, sizes = [[1080, 1082], [1080, 1062], [1080, 1061]]) {
  return rows.flatMap(row => {
    if (row.name !== 'hierarchy') return [row]
    const { stage, revision, nodes } = row.data
    const sequence = 2 * stage + 1
    const [width, height] = sizes[stage]
    const content = [Math.max(width, 788), Math.max(height, 1062)]
    row.data.viewport = { sequence, screen: [0, 377, width, height], client: [width, height], content }
    nodes.forEach((n, i) => { n.id = [2, 4, 5, 7, 8, 9, 10, 11, 24][i] })
    if (height < 1062 || width < 788) nodes.unshift({
      id: 1, role: 'scroll', name: null, blank: true, scrollable: true, forward: true, backward: true,
      disabled: false, checked: false, selected: false, value7: false, value3: false,
      frame: [0, 377, 80, 1019]
    })
    return [{ name: 'access', phase: 'reader', data: { operation: 'installed', sequence, revision } }, row]
  })
}

const readerFixture = () => androidReader(readerRows())
function invalidReader(change) {
  const rows = readerFixture()
  const stages = rows.filter(r => r.name === 'hierarchy').map(r => r.data)
  change(stages[2], stages, rows)
  assert.throws(() => verifyReader(rows, 'android', false), { code: 'ERR_ASSERTION' })
}

test('reader scroll geometry matches the installed Android viewport in pixels', () => {
  verifyReader(readerFixture(), 'android', false)
  verifyReader(androidReader(readerRows(), [[787, 1100], [788, 1062], [787, 1061]]), 'android', false)
  invalidReader(s => { delete s.viewport })
  invalidReader((s, all) => { all[0].viewport.screen[1] = '377' })
  invalidReader(s => { s.viewport.screen[1] = '377' })
  invalidReader(s => { s.viewport.client[0] = 1079 })
  invalidReader(s => { s.viewport.client[1]++ })
  invalidReader(s => { s.viewport.content[0] = 1079 })
  invalidReader(s => { s.viewport.content[1] = '1062' })
  invalidReader(s => { s.viewport.content.push(1) })
  invalidReader(s => { s.viewport.screen[3] = s.viewport.client[1] = 0 })
  invalidReader(s => { s.viewport.content[1] = 1061 })
  invalidReader((s, all) => { all[1].viewport.content[1]++ })
  invalidReader((s, all) => { all[1].viewport.content[0]++ })
})

test('reader captures the latest installed plan for the same Android revision', () => {
  verifyReader(readerFixture(), 'android', false)
  invalidReader((s, all, rows) => { rows.splice(-2, 1) })
  invalidReader((s, all, rows) => { rows.at(-2).data.revision-- })
  invalidReader((s, all, rows) => { rows.at(-2).phase = 'plain' })
  invalidReader((s, all, rows) => { rows.at(-2).data.sequence++ })
  invalidReader((s, all, rows) => { rows.at(-2).data.sequence = s.viewport.sequence = '5' })
  invalidReader((s, all, rows) => { rows.at(-2).data.sequence = s.viewport.sequence = all[1].viewport.sequence })
  invalidReader((s, all, rows) => { rows.at(-2).data.sequence = s.viewport.sequence = 2 })
  invalidReader((s, all, rows) => { rows.splice(-1, 0, {
    name: 'access', phase: 'reader', data: { operation: 'installed', sequence: 6, revision: 8 }
  }) })
})

test('reader accepts only a canonical first body scroller when the native plane overflows', () => {
  verifyReader(readerFixture(), 'android', false)
  for (const [field, bad] of Object.entries({
    id: 2, role: 'text', name: 'unexpected', blank: false, scrollable: false, forward: false, backward: false,
    disabled: true, selected: true, checked: true, value7: true, value3: true
  })) invalidReader(s => { s.nodes[0][field] = bad })
  invalidReader(s => { s.nodes[0].id = '1' })
  invalidReader(s => { s.nodes[0].frame[1]++ })
  invalidReader(s => { s.nodes[0].frame[2]++ })
  invalidReader(s => { s.nodes[0].frame[3] = 0 })
  invalidReader(s => { s.nodes[0].frame[3] = 1019.5 })
  invalidReader(s => { s.nodes.shift() })
  invalidReader(s => { s.nodes.push(s.nodes.shift()) })
  invalidReader(s => { s.nodes.unshift(s.nodes[0]) })
  invalidReader((s, all) => { all[0].nodes.unshift(s.nodes[0]) })
  const ios = readerRows()
  ios[5].data.nodes.unshift(readerFixture().at(-1).data.nodes[0])
  assert.throws(() => verifyReader(ios, 'ios', false), { code: 'ERR_ASSERTION' })
})

test('reader verifies all nine Android semantic owners and values after the scroll row', () => {
  verifyReader(readerFixture(), 'android', false)
  invalidReader(s => { s.nodes[2].value7 = false })
  invalidReader(s => { s.nodes[3].selected = false })
  invalidReader(s => { s.nodes[4].disabled = false })
  invalidReader(s => { s.nodes[5].checked = false })
  invalidReader(s => { s.nodes[6].value3 = false })
  invalidReader(s => { s.nodes[8].name = 'Saved 7' })
  invalidReader(s => { s.nodes[1].role = 'text' })
  invalidReader(s => { s.nodes[9].frame[3] = 0 })
  invalidReader(s => { s.nodes[9].id = 11 })
  invalidReader((s, all) => { all[0].nodes[0].id = 1 })
  invalidReader(s => { s.nodes[2].id = 5; s.nodes[3].id = 4 })
})

function feedbackRows(ios) {
  const call = n => ({
    phase: 'feedback', name: 'haptic', ns: String(n*10+2),
    data: { invoked: true, observedNs: String(n*10), ...(ios
      ? { api: 'UISelectionFeedbackGenerator.selectionChanged', returned: null, request: String(n) }
      : { api: 'View.performHapticFeedback', returned: n === 1, outcome: n === 1 ? 'ok' : 'failed' }) }
  })
  return [call(1), call(2), { phase: 'feedback', name: 'haptic-result', ns: '30',
    data: { statuses: ['ok', ios ? 'ok' : 'failed', 'unavailable', 'unavailable'] } },
    { phase: 'feedback', name: 'perceived', ns: '40', data: { felt: false } }]
}

test('haptic evidence binds ordered calls, outcomes and disabled probes to feedback', () => {
  for (const platform of ['ios', 'android']) {
    const rows = feedbackRows(platform === 'ios')
    verifyHaptics(rows.slice(0, 3), platform, false)
    rejectChanges(data => verifyHaptics(data, platform, true), rows, [
      r => r.splice(1, 0, r.splice(2, 1)[0]), r => r.splice(2, 0, r.pop()),
      r => { r[0].phase = 'scroll' }, r => { r[2].phase = 'reader' }, r => { r[3].phase = 'reader' },
      r => { r[0].data.invoked = 1 }, r => { r[1].data.observedNs = '9' },
      r => { r[1].data.observedNs = '23' }, r => { r[3].data.felt = 'false' },
      r => { r[2].data.statuses[2] = 'ok' }, r => { r[2].data.statuses[3] = 'failed' },
      r => r.pop(), r => { r[2].data.statuses = { ...r[2].data.statuses, length: 4 } },
      ...(platform === 'android' ? [r => { delete r[1].data.outcome }, r => { r[1].data.outcome = 'cancelled' }]
        : [r => { r[1].data.request = '1' }, r => { r[2].data.statuses[1] = 'failed' }])
    ])
  }
})

function scrollTranscript() {
  const rows = []
  const add = (operation, sequence, view, y, time, duration = 0, seen = time + duration) => {
    rows.push({ name: 'scroll', phase: 'scroll', ns: String(seen),
      data: { operation, sequence, view, y, time: String(time), duration: String(duration) } })
  }
  add('plan', 0, 1, 0, 1)
  add('script', 1, 5, 37, 2)
  add('end', 2, 5, 37, 3)
  add('processed', 1, 5, 37, 4, 2)
  add('processedEnd', 2, 5, 37, 6, 1)
  add('drag', 3, 2, 37, 8) // coalesced into position 4
  add('drag', 4, 2, 150, 9)
  add('momentum', 5, 2, 171, 10)
  add('momentum', 6, 2, 220, 11)
  // Both callbacks reach the UI after native scrolling has moved on.
  add('processed', 4, 2, 150, 9, 1, 200000012)
  add('processed', 5, 2, 171, 10, 200000000, 200000013)
  add('processed', 6, 2, 220, 200000010, 3, 200000014)
  add('end', 7, 2, 220, 200000015)
  add('processedEnd', 7, 2, 220, 200000016, 3, 200000020)
  return rows
}

const scrollFault = (change, pattern) => {
  const rows = scrollTranscript()
  change(rows.map(r => r.data), rows)
  assert.throws(() => verifyScrollTurns(rows, 'android'), pattern)
}

test('scroll turns retain the original native position across coalescing', () => {
  for (const platform of ['android', 'ios']) {
    const rows = scrollTranscript()
    assert.equal(verifyScrollTurns(rows, platform), rows[10].data)
  }
  scrollFault(e => { e[7].view = 5 }, /target changed/)
  scrollFault(e => { e[10].y++ }, /offset changed/)
  // Position 3 has no worker response to expose a sequence error indirectly.
  scrollFault(e => { e[5].sequence = '3' }, /native position sequence/)
  scrollFault(e => { e[7].sequence = '5' }, /native position sequence/)
  scrollFault(e => { e[5].sequence = 4 }, /native position sequence/)
  scrollFault(e => { e[8].sequence = 7 }, /native position sequence/)
  scrollFault(e => { e[10].sequence = '5' }, /No native input/)
  scrollFault(e => { e[10].sequence = 100 }, /No native input/)
  // This row also cannot claim a worker duration. Check that ordering
  // itself fails first, without wrapping an unrelated later assertion.
  const early = scrollTranscript()
  early[1].data.duration = '1'
  let first
  try { verifyScrollTurns(early, 'android') } catch (error) {
    if (!(error instanceof assert.AssertionError)) throw error
    first = error.message
  }
  assert.equal(first, 'Scroll observed before completion')
  scrollFault((e, rows) => { e[8].duration = '1'; rows[8].ns = '12' }, /claims worker time/)
  scrollFault((e, rows) => { rows[5].phase = 'reader' }, /scroll/)
  scrollFault(e => { e[9].operation = 'receipt' }, /Unknown scroll/)
  scrollFault(e => { e[5].view = 0 }, { code: 'ERR_ASSERTION' })
  scrollFault(e => { e[5].y = '37' }, { code: 'ERR_ASSERTION' })
})

test('scroll turns require every nested end exactly once in sequence', () => {
  scrollFault((_, rows) => { rows.splice(4, 1) }, /Missing scroll end/)
  scrollFault(e => { e[4].operation = 'processed' }, /Unexpected scroll end/)
  scrollFault(e => { e[3].operation = 'processedEnd' }, /Unexpected scroll end/)
  scrollFault(e => { e[4].y = 36 }, /offset changed/)
  scrollFault((_, rows) => {
    const duplicate = structuredClone(rows[4])
    duplicate.data.time = '7'
    duplicate.data.duration = '0'
    rows.splice(5, 0, duplicate)
  }, /repeated or reordered/)
  scrollFault((_, rows) => {
    const earlier = structuredClone(rows[5])
    earlier.data.operation = 'processed'
    earlier.data.time = '10'
    earlier.ns = rows[9].ns
    rows.splice(10, 0, earlier)
  }, /repeated or reordered/)
})

test('scroll clocks order publication, worker completion and UI delivery separately', () => {
  scrollFault(e => { e[5].time = '2' }, /moved backwards/)
  scrollFault(e => { e[3].time = '1' }, /before publication/)
  scrollFault(e => { e[11].time = '200000009' }, /overlap/)
  scrollFault(e => { e[13].duration = '5' }, /before completion/)
  for (const invalid of ['1.5', '03', '1e1', ' 3', '+3', '-1', '', '0'.repeat(70), 3]) {
    scrollFault(e => { e[13].duration = invalid }, /Invalid scroll clock/)
  }
  const rows = scrollTranscript()
  rows.at(-1).ns = String(1n << 63n)
  assert.throws(() => verifyScrollTurns(rows, 'android'), /out of range/)
  assert.equal(verifyScrollTurns(rows, 'ios'), rows[10].data)
  rows.at(-1).ns = String((1n << 64n) - 1n)
  assert.equal(verifyScrollTurns(rows, 'ios'), rows[10].data)
  rows.at(-1).ns = String(1n << 64n)
  assert.throws(() => verifyScrollTurns(rows, 'ios'), /out of range/)
})

test('only the first outer inertial crossing can prove busy scrolling', () => {
  for (const phase of ['script', 'drag']) {
    scrollFault(e => { e[7].operation = phase }, /first outer inertial crossing/)
  }
  scrollFault(e => { e[7].y = e[10].y = 170 }, /first outer inertial crossing/)
  scrollFault(e => { e[6].y = e[9].y = 174 }, /first outer inertial crossing/)
  scrollFault(e => { e[10].duration = '199999999' }, /first outer inertial crossing/)
  scrollFault(e => { e[7].view = e[10].view = 5; e[8].view = e[11].view = 5 }, /No long outer/)
})

test('the interaction report binds visible movement to the original busy turn', () => {
  const rows = scrollTranscript()
  for (const r of rows.slice(-2)) {
    r.data.sequence = 9
    r.data.y = 280
  }
  const position = (sequence, y, time) => ({ name: 'scroll', ns: String(time), phase: 'scroll',
    data: { view: 2, operation: 'momentum', sequence, y, time: String(time), duration: '0' } })
  const frame = (ns, y) => ({ name: 'frame', ns: String(ns), phase: 'scroll',
    data: { y, sticky: 0, same: true, count: 76 } })
  rows.splice(9, 0, position(7, 240, 12), position(8, 280, 13), frame(20, 220), frame(30, 240), frame(40, 280))
  rows.push({ name: 'scrolled', phase: 'scroll', ns: '200000021', data: {
    same: true, count: 76, taps: [6, 6, 7], stats: {
      down: 1, capture: 1, released: 1, clicks: 1, output: 1, moved: 1, focus: true,
      nestedFocus: [false, true], contacts: [[40, 20, 100], [45, 25, 100]],
      cancelled: 2, touchCancelled: 2, beforeOuter: 0, afterScript: 37, innerMax: 99,
      stickyError: 0, hit: [90, 255, 20, 10], blockedMs: 200, finalPosition: 280
    }
  } })
  verifyScroll(rows, false, 'ios')
  const corrupt = (change, expectation) => {
    const altered = structuredClone(rows)
    change(altered)
    assert.throws(() => verifyScroll(altered, false, 'ios'), expectation)
  }
  corrupt(r => { r[6].data.y = r[14].data.y = 171 }, /first outer inertial crossing/)
  corrupt(r => { r[12].data.y = 220 }, /invalid moving frame/)
  corrupt(r => { r[12].ns = '20' }, /invalid moving frame/)
  corrupt(r => { r[12].phase = 'plain' }, /invalid moving frame/)
  corrupt(r => { r[12].data.y = '240' }, /invalid moving frame/)
  corrupt(r => { r[9].data.time = '11' }, /distinct native updates/)
  corrupt(r => { r[11].ns = '10' }, /had 2 moving frames/)
  corrupt(r => { r[13].ns = '200000010' }, /had 2 moving frames/)
  corrupt(r => { r[7].data.y += 2 }, /offset changed/)
})

test('resize receipts require a mismatched installed client followed by a fresh plan for the same stage', () => {
  const rows = readerFixture()
  const mount = { name: 'access', phase: 'reader', data: { operation: 'installed', sequence: 4, revision: 5 } }
  const moved = { name: 'reader-resize', phase: 'reader', data: { stage: 2, revision: 5,
    viewport: { sequence: 4, screen: [0, 377, 1080, 1038], client: [1080, 1858], content: [1080, 1858] } } }
  rows.splice(-2, 0, mount, moved)
  const sample = a => a.at(-3).data
  rejectChanges(a => verifyReader(a, 'android', false), rows, [
    a => { a.at(-3).phase = 'scroll' },
    a => { a.at(-4).phase = 'scroll' },
    a => { a.at(-4).data.operation = 'action' },
    a => { sample(a).stage = 1 },
    a => { sample(a).revision++ },
    a => { sample(a).revision = a.at(-4).data.revision = 0 },
    a => { sample(a).viewport.sequence-- },
    a => { a.at(-4).data.sequence = 5 },
    a => { sample(a).viewport.sequence = a.at(-4).data.sequence = 3 },
    a => { sample(a).viewport.sequence = a.at(-4).data.sequence = 5 },
    a => { sample(a).viewport.sequence = a.at(-4).data.sequence = 3.5 },
    a => { sample(a).viewport.client[1] = 1038 },
    a => { sample(a).viewport.client[1] = 0 },
    a => { sample(a).viewport.client.push(23) },
    a => { sample(a).viewport.screen[2] = '1080' },
    a => { sample(a).viewport.screen.pop() },
    a => { sample(a).viewport.screen.push(1) },
    a => { sample(a).viewport.screen[2] = 0 },
    a => { sample(a).viewport.client[0] = 2.5 },
    a => { sample(a).viewport.content[0] = 1080.5 },
    a => { sample(a).revision = a.at(-4).data.revision = 4.5 },
    a => {
      a.push({ ...mount, data: { ...mount.data, sequence: 6 } },
        { ...moved, data: { ...moved.data, stage: 3, viewport: { ...moved.data.viewport, sequence: 6 } } })
    },
    a => { sample(a).viewport.screen[3] = -1 },
    a => { sample(a).viewport.content[1] = 1857 },
    a => { sample(a).viewport.content.push(0) },
    a => { a.splice(-2, 0, structuredClone(a.at(-3))) },
    a => { a.push(structuredClone(a.at(-3))) },
    a => { a.splice(-4, 1) }
  ])
  sample(rows).viewport.client = [1079, 1038]
  verifyReader(rows, 'android', false)
})
