import assert from 'node:assert/strict'
import { lstatSync, readFileSync, writeFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { webKeys } from './index.mjs'
import { verifyWebTrial } from './verify.mjs'
import { canonical, captureFonts, captureFrame, digest } from './visual.mjs'

// Executed only in an unmeasured stock WebView on its own clean profile.
// It receives selectors and resource identities, never reference geometry.
// Returning null asks the native caller to wait for an actual document state.
function inspectDevice(config, captureFrame, captureFonts) {
  const { selector, control, phase, scene, assets, href } = config
  if (location.href !== href || !document.body || !document.querySelector(selector)) return null
  if (phase !== 'first' && (document.readyState !== 'complete' || document.fonts.status !== 'loaded')) return null
  if (control && (!document.querySelector(control) || document.querySelector(control).disabled)) return null
  if (scene === 'wordpress') {
    if (!document.querySelector('#marker')?.naturalWidth ||
        document.querySelector('#weather')?.contentDocument?.querySelector('p')?.textContent !== 'Clear skies' ||
        document.querySelector('#steps')?.innerText !== (phase === 'after' ? '1' : '0')) return null
  }
  if (scene === 'react-tooltip' || scene === 'vue-hydration') {
    if (typeof globalThis.frameworkState !== 'function') return null
    const state = JSON.parse(globalThis.frameworkState())
    if (!state.frames.length || state.responses.length !== (phase === 'after' ? 1 : 0)) return null
    if (state.errors.length || !state.preservedButton || !state.preservedInput) throw Error('Framework state')
    if (phase === 'after' && (!state.clicks[0]?.trusted || state.responses[0] !== '1')) throw Error('Input state')
  }
  const frame = captureFrame({ marker: selector, control })
  if (phase === 'after' && frame.marker.text !== config.response) return null
  function asset(url) {
    const file = assets.find(f => url === f.url)
    if (!file) throw Error('Unknown device asset')
    return file
  }
  for (const item of frame.items) if (item.kind === 'image') {
    item.sha256 = asset(item.source).sha256
    delete item.source
  }
  const fonts = []
  for (const { family, url } of captureFonts()) {
    const { sha256, bytes } = asset(url)
    if (!fonts.some(f => f.family === family && f.sha256 === sha256)) {
      fonts.push({ sha256, bytes, family, format: /\.woff2/i.test(url) ? 'woff2' : 'woff' })
    }
  }
  if (!visualViewport || !visualViewport.scale) throw Error('Missing viewport')
  return { ...frame, fonts, documentScale: visualViewport.scale,
    visualViewport: { width: visualViewport.width, height: visualViewport.height } }
}

const phases = scene => scene.scene === 'streaming' ? ['first', 'before', 'after'] : ['before', 'after']

function expressions(scene, record) {
  assert.equal(record.key, scene.key)
  assert.equal(record.payloadSHA256, scene.payloadSHA256)
  assert.equal(digest(canonical(scene.resources)), scene.payloadSHA256)
  const { origin, entry } = record
  assert.equal(digest(canonical({ origin, entry })), scene.originSHA256)
  assert.match(origin, /^https:\/\/127\.0\.0\.1:\d+$/)
  const assets = []
  assert.equal(scene.resources.length, record.routes.length)
  for (const [index, { route, method, sha256, bytes }] of record.routes.entries()) {
    const resource = scene.resources[index]
    assert.equal(digest(method + ' ' + route), resource.routeSHA256)
    assert.equal(resource.sha256, sha256)
    assert.equal(resource.bytes, bytes)
    if (method === 'GET' && /\.(?:png|jpe?g|webp|svg|woff2?)(?:[?]|$)/i.test(route)) {
      assert.equal(new URL(route, origin).origin, origin)
      assets.push({ url: origin + route, sha256, bytes })
    }
  }
  return Object.fromEntries(phases(scene).map(phase => {
    const reference = scene.view[phase]
    const detail = phase === 'after' && ['plain-mpa', 'streaming'].includes(scene.scene)
    const config = { phase, scene: scene.scene, selector: reference.marker.selector,
      control: reference.tap?.selector, assets, href: origin + (detail ? '/paths/ridge.html' : entry),
      response: phase === 'after' ? reference.marker.text : undefined }
    const expression = '(' + inspectDevice.toString() + ')(' + JSON.stringify(config) + ',' +
      captureFrame.toString() + ',' + captureFonts.toString() + ')'
    return [phase, expression]
  }))
}

// The generated collector, including any asset URLs, stays in the private
// calibration bundle. Only SHA-256 digests may be archived as recipes.
export function installCalibration({ assets, scenes }) {
  assert.ok(isAbsolute(assets))
  const source = join(assets, 'web.json')
  assert.ok(lstatSync(source).isFile() && (lstatSync(source).mode & 0o077) === 0)
  const records = JSON.parse(readFileSync(source)).scenes
  const collectors = {}, recipes = {}
  for (const [key, record] of Object.entries(records)) {
    const scene = scenes[key]
    assert.equal(key, scene.key)
    const code = collectors[key] = expressions(scene, record)
    recipes[key] = Object.fromEntries(Object.entries(code).map(([phase, script]) => [phase, digest(script)]))
  }
  assert.ok(Object.keys(collectors).length)
  writeFileSync(join(assets, 'calibration.json'), JSON.stringify(collectors) + '\n', { mode: 0o600, flag: 'wx' })
  return recipes
}

// One approved platform identity, one cold unmeasured WebView pass per
// remote input. Derive the measured template from raw frames alone.
const hash = /^[a-f0-9]{64}$/
const fingerprint = value => digest(canonical(value))
const sorted = list => list.map(canonical).sort()
const exact = (object, keys) => assert.deepEqual(Object.keys(object).sort(), [...keys].sort())
const positive = n => Number.isFinite(n) && n > 0

function profile(row, platform, viewport, scene) {
  const e = row.environment
  assert.deepEqual(e.viewport, [viewport.width, viewport.height])
  assert.equal(e.scale, viewport.scale)
  assert.ok(positive(e.textScale))
  const fields = ['webview', 'osBuild', ...(platform === 'ios' ? ['webKitExecutable', 'contentSize'] : ['model'])]
  for (const field of fields) {
    assert.ok(typeof e[field] === 'string' && e[field].length && !/unavailable|unknown/i.test(e[field]), field)
  }
  assert.deepEqual(e.fonts, [...new Set(e.fonts)].sort())
  assert.ok(e.fonts.length)
  for (const id of e.fonts) assert.match(id, hash)
  const faces = scene.view.fonts.map(({sha256}) => {
    const matches = e.faces.filter(face => face.sourceSHA256 === sha256)
    assert.ok(matches.length === 1 && e.fonts.includes(sha256), 'Missing device font source')
    assert.match(matches[0].decodedSHA256, hash)
    return [sha256, matches[0].decodedSHA256]
  })
  return { ...Object.fromEntries(fields.map(k => [k,e[k]])), viewport, textScale:e.textScale,
    fonts:e.fonts, faces, bounds:row.observed }
}

function rectangle(item) {
  const r = item.rect
  assert.ok(r.length === 4 && r.every(Number.isFinite) && positive(r[2]) && positive(r[3]))
  assert.match(item.color, /^#[0-9a-f]{8}$/)
  assert.match(item.background, /^#[0-9a-f]{8}$/)
  for (const key of ['source','url','href','cookie','headers','html']) assert.ok(!Object.hasOwn(item,key))
}

function observedFrame(actual, desktop, viewport, fonts) {
  const { documentScale, visualViewport, fonts: observed, ...frame } = actual
  exact(frame,['viewport','marker','items','background',...(desktop.tap ? ['tap'] : [])])
  assert.deepEqual(frame.viewport, viewport)
  assert.equal(documentScale, 1)
  for (const axis of ['width','height']) {
    assert.ok(positive(visualViewport[axis]) && Math.round(visualViewport[axis]) === viewport[axis],
      'WebView visual viewport differs from the device surface')
  }
  assert.deepEqual(sorted(observed), sorted(fonts))
  for (const marker of desktop.tap ? ['marker','tap'] : ['marker']) {
    const item = frame[marker]
    rectangle(item)
    for (const key of ['text','tag','id','selector']) assert.equal(item[key],desktop[marker][key])
    const [x,y,w,h] = item.rect
    assert.ok(x < viewport.width && y < viewport.height && x+w > 0 && y+h > 0)
    if (marker === 'tap') assert.ok(x >= 0 && y >= 0 && x+w <= viewport.width && y+h <= viewport.height)
  }
  assert.ok(frame.items.length && frame.items.length <= 10000)
  for (const item of frame.items) {
    rectangle(item)
    assert.ok(['box','text','image'].includes(item.kind))
    if (item.kind === 'text') assert.equal(typeof item.text,'string')
    if (item.kind === 'image') assert.match(item.sha256,hash)
  }
  const images = f => f.items.filter(i => i.kind === 'image').map(i => i.sha256).sort()
  const words = f => f.items.filter(i => i.kind === 'text').map(i => i.text).join('').replace(/\s/g,'')
  assert.deepEqual(images(frame), images(desktop))
  assert.equal(words(frame), words(desktop), 'Visible document content changed')
  return frame
}

export function verifyCalibration({sha,stage,platform,physical,viewport,scenes,recipes,rows,identity,device}) {
  assert.match(sha,/^[a-f0-9]{40}$/)
  assert.ok(['ios','android'].includes(platform))
  assert.ok(['integration','w13','candidate','main'].includes(stage))
  assert.ok(typeof physical === 'boolean' && (physical || stage === 'integration'))
  if (physical) {
    assert.ok(device.physical && device.available && device.model && device.osBuild)
    assert.equal(device.platform, platform)
  } else assert.equal(device,null)
  for (const key of ['leafSHA256','caSHA256']) assert.match(identity[key],hash)
  exact(recipes,webKeys)
  assert.equal(rows.length,webKeys.length)
  const prepared = {...scenes}
  const entries = {}
  for (const [index, row] of rows.entries()) {
    const { trial, calibration } = row
    const {key} = trial
    const scene = scenes[key]
    assert.ok(webKeys.includes(key) && !Object.hasOwn(entries,key))
    assert.equal(row.sha,sha)
    assert.equal(row.status,'PASS')
    assert.equal(row.cleanProfile,true)
    assert.equal(row.primed,null)
    assert.equal(row.payloadSHA256,scene.payloadSHA256)
    assert.equal(trial.payloadSHA256,scene.payloadSHA256)
    assert.deepEqual([trial.index,trial.cell,trial.host,trial.source,trial.warmup,trial.cache],
      [index,0,'webview','web',false,'cold-reset'])
    verifyWebTrial(scene, trial, row.server, identity)
    const reference = scene.view
    assert.deepEqual(reference.viewport,viewport)
    exact(calibration,phases(scene))
    exact(recipes[key],phases(scene))
    assert.deepEqual(row.calibrationScripts,recipes[key])
    const frames = {}
    for (const phase of phases(scene)) {
      assert.match(recipes[key][phase],hash)
      frames[phase] = observedFrame(calibration[phase],reference[phase],viewport,reference.fonts)
    }
    const { before, after, first } = frames
    const view = { viewport, ...frames, body: (first ?? before).marker,
      tap:{...before.tap,label:before.tap.text}, fonts:reference.fonts, systemFontDigestsRequired:true }
    assert.notDeepEqual(before.items, after.items)
    const environment = profile(row,platform,viewport,scene)
    prepared[key] = {...scene,view}
    entries[key] = { key, payloadSHA256:scene.payloadSHA256, desktopSHA256:fingerprint(reference),
      viewSHA256:fingerprint(view), recipeSHA256:fingerprint(recipes[key]), rowSHA256:fingerprint(row),
      inputFonts:reference.fonts, environment }
  }
  exact(entries,webKeys)
  return { scenes:prepared, provenance:{ protocol:1,sha,stage,platform,physical,viewport,
    device,identity,entries,rowsSHA256:fingerprint(rows) } }
}

export function verifyCalibratedTrial({row,provenance,device}) {
  const {trial} = row
  assert.ok(!Object.hasOwn(row,'calibration') && !Object.hasOwn(row,'calibrationScripts'))
  assert.equal(row.sha,provenance.sha)
  assert.deepEqual(device,provenance.device)
  const entry = provenance.entries[trial.key]
  assert.equal(row.payloadSHA256,entry.payloadSHA256)
  assert.equal(trial.payloadSHA256,entry.payloadSHA256)
  const scene = { view:{fonts:entry.inputFonts} }
  const observed = profile(row,provenance.platform,provenance.viewport,scene)
  assert.deepEqual(observed,entry.environment,'Measured device, WebView, viewport or font set changed')
  return entry.viewSHA256
}
