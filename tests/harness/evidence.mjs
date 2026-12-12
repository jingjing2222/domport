import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, relative, resolve, sep } from 'node:path'

const contract = file => JSON.parse(readFileSync(new URL('../../contracts/' + file, import.meta.url)))
export const matrix = contract('matrix/applications.json')
export const runners = contract('matrix/runners.json')
export const standards = contract('matrix/standards.json')
export const fixtures = contract('fixtures/sha256.json')
export const digest = data => createHash('sha256').update(data).digest('hex')
export const fullStages = ['w13', ...matrix.stages]
const record = value => value && typeof value === 'object' && !Array.isArray(value)
const text = value => typeof value === 'string' && value.trim().length > 0
const decimal = value => typeof value === 'string' && /^[1-9][0-9]*$/.test(value)
const unique = (list, label) => assert.equal(new Set(list).size, list.length, label + ' duplicate')
function exact(actual, expected, label) {
  assert.ok(record(actual), 'Missing ' + label)
  assert.deepEqual(Object.keys(actual).sort(), [...expected].sort(), label + ' inventory')
}

// All evidence travels with the run. Reject links or paths escaping that directory.
export function artifact(directory, name) {
  assert.ok(text(name) && !isAbsolute(name), 'Missing or absolute evidence path')
  const root = realpathSync(directory)
  const file = realpathSync(resolve(root, name))
  const path = relative(root, file)
  assert.ok(path && path !== '..' && !path.startsWith('..' + sep) && !isAbsolute(path),
    'Evidence outside the run directory')
  const info = statSync(file)
  assert.ok(info.isFile() && info.size > 0, 'Missing or empty evidence ' + name)
  return readFileSync(file)
}

function content(directory, ref) {
  assert.ok(record(ref), 'An artifact path and SHA-256 are required')
  const bytes = artifact(directory, ref.path)
  assert.equal(digest(bytes), ref.sha256, 'Artifact digest mismatch ' + ref.path)
  return bytes
}

function passed(result, sha, label) {
  assert.ok(record(result), 'Missing ' + label)
  assert.equal(result.status, 'PASS', label + ' did not pass')
  assert.equal(result.sha, sha, label + ' wrong build')
  assert.ok(text(result.evidence), label + ' lacks evidence')
}

export function validateObservation(event, expected) {
  assert.ok(record(event) && record(event.data), 'Invalid observation')
  for (const field of ['sha', 'bundleSha256', 'runner', 'device', 'osBuild', 'adapter']) {
    assert.ok(text(expected[field]), 'Missing ' + field)
    assert.equal(event[field], expected[field], 'Observation ' + field)
  }
  assert.equal(event.engine, 'domport', 'A reference renderer or contract host cannot pass')
  assert.ok(text(event.type) && text(event.origin), 'Missing observation type or origin')
  for (const field of ['surfaceId', 'generation', 'monotonicNs']) {
    assert.ok(decimal(event[field]), 'Bad ' + field)
  }
  for (const field of ['elementId', 'requestId']) {
    assert.ok(event[field] === null || decimal(event[field]), 'Bad ' + field)
  }
  assert.ok(Number.isSafeInteger(event.sequence) && event.sequence > 0, 'Bad observation sequence')
  for (const key of ['fallback', 'mock', 'provisional', 'skipped', 'flaky', 'timedOut']) {
    assert.ok(!event.data[key], 'Disallowed ' + key + ' evidence')
  }
}

function one(events, type) {
  const hits = events.filter(event => event.type === type)
  assert.equal(hits.length, 1, 'Expected exactly one ' + type)
  return hits[0]
}

export function validateRender(events) {
  const read = one(events, 'render-read')
  const first = one(events, 'render-first')
  const tap = one(events, 'render-tap')
  const update = one(events, 'render-update')
  const idle = one(events, 'render-idle')
  assert.equal(read.bundleSha256, fixtures['render.js'], 'Wrong fixed JS input')
  assert.ok(read.sequence < first.sequence && first.sequence < tap.sequence &&
    tap.sequence < update.sequence && update.sequence < idle.sequence, 'Incorrect DOM round trip order')
  for (const event of [first, tap, update, idle]) {
    assert.equal(event.surfaceId, read.surfaceId, 'Wrong surface')
    assert.equal(event.generation, read.generation, 'Stale document')
  }
  assert.ok(decimal(first.elementId), 'Initial view ID missing')
  assert.equal(tap.elementId, first.elementId, 'Wrong tap target')
  assert.equal(update.elementId, first.elementId, 'Changed view ID')
  assert.equal(read.data.width, 300)
  assert.equal(read.data.synchronous, true)
  assert.equal(first.data.width, 300)
  assert.equal(first.data.batches, 1)
  assert.equal(first.data.creations, 1)
  assert.ok(text(first.data.nativeObject), 'Missing native identity')
  assert.equal(tap.data.source, 'native')
  assert.equal(tap.data.deliveries, 1)
  assert.equal(update.data.nativeObject, first.data.nativeObject, 'Replaced native object')
  assert.equal(update.data.width, 200)
  assert.equal(update.data.creations, 0)
  assert.equal(idle.data.batches, 0)
}

const hostedModel = 'Hosted Pixel 6 x86_64'
function hostedAndroid(stage, osBuild) {
  // The Linux integration job launches an API 36 Google APIs AVD. It
  // exercises the SDK and is never an acceptance or hardware runner.
  return stage === 'integration' && process.env.GITHUB_ACTIONS === 'true' &&
    process.env.RUNNER === 'github-Linux-X64' &&
    /^google\/sdk_gphone64_x86_64\/emu64xa?:16\/[\w.-]+\/\d+:userdebug\/dev-keys$/.test(osBuild)
}
export function androidImage({stage, abi, osBuild, screen, density}) {
  const pinned = runners.android.avdImages.find(pin => pin.abi === abi && pin.fingerprint === osBuild)
  const pin = pinned ?? (abi === 'x86_64' && hostedAndroid(stage, osBuild) ? {
    abi, fingerprint:osBuild, api:36, os:'16', model:hostedModel, screen:'1080x2400', dpi:420, smoke:true
  } : null)
  assert.ok(pin && screen.endsWith(pin.screen) && density.endsWith(' ' + pin.dpi),
    'Unexpected Android image, screen or density ' + JSON.stringify({stage,abi,osBuild,screen,density}))
  return pin
}

function validateDevice(proof) {
  const { platform, physical, device, osBuild, adapter, check } = proof
  assert.equal(typeof physical, 'boolean', 'Missing device class')
  const adapters = platform === 'ios' ? ['uikit', 'rn-ios'] : ['android-view', 'rn-android']
  assert.ok(adapters.includes(adapter), 'Wrong OS adapter or fake host')
  if (['interaction', 'performance', 'startup'].includes(check)) {
    assert.ok(physical, check + ' requires hardware')
  }
  if (physical) {
    const pin = runners[platform].physical
    assert.equal(device, pin.model, 'Hardware does not match the frozen matrix')
    assert.ok(osBuild.includes(pin.build ?? pin.fingerprint), 'Physical OS build mismatch')
  } else if (platform === 'ios') {
    const pin = runners.ios.simulator
    assert.equal(device, pin.model)
    assert.ok(osBuild.includes(pin.build), 'Simulator build mismatch')
  } else {
    assert.ok(runners.android.avdImages.some(pin =>
      pin.model === device && osBuild === pin.fingerprint) ||
      (device === hostedModel && hostedAndroid(proof.stage, osBuild) && proof.runner === process.env.RUNNER),
    'Emulator build mismatch')
  }
}

function validateStandards(details, name) {
  const pin = standards[name]
  assert.equal(details.commit, pin.commit)
  assert.equal(details.inventoryPaths, pin.inventoryPaths)
  assert.equal(details.inventorySHA256, pin.inventorySHA256)
  exact(details.files, pin.mandatory, name + ' source files')
  let count = 0
  for (const variants of Object.values(details.files)) {
    assert.ok(Array.isArray(variants) && variants.length > 0)
    unique(variants.map(item => item.id), name + ' variants')
    for (const variant of variants) {
      assert.ok(text(variant.id) && variant.status === 'PASS')
      assert.ok(Number.isSafeInteger(variant.assertions) && variant.assertions > 0)
      count++
    }
  }
  assert.equal(count, pin.mandatoryVariants, name + ' variant count')
  assert.ok(Array.isArray(details.unsupported) && Array.isArray(details.exclusions))
}

function nativeViews(directory, proof) {
  const png = content(directory, proof.screenshot)
  assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', 'PNG screen missing')
  assert.ok(png.length > 24 && png.readUInt32BE(16) && png.readUInt32BE(20), 'Empty screenshot')
  const views = content(directory, proof.hierarchy).toString().trim()
  assert.ok(views.length > 0 && !/(?:WKWebView|UIWebView|android\.webkit\.WebView)/.test(views),
    'Missing native hierarchy or browser fallback')
}

export function validateProof(directory, proof, expected) {
  assert.ok(record(proof))
  for (const key of ['stage', 'sha', 'platform', 'check', 'case', 'mode']) {
    assert.equal(proof[key], expected[key], 'Wrong proof ' + key)
  }
  assert.equal(proof.engine, 'domport', 'Missing real Domport execution')
  assert.equal(proof.host, 'runtime', 'Fake or provisional host')
  assert.equal(proof.executed, true)
  assert.equal(proof.exit, 0)
  assert.equal(proof.fallback, false)
  for (const field of ['failed', 'skipped', 'flaky', 'timedOut']) assert.equal(proof[field], 0, field)
  assert.ok(text(proof.command) && text(proof.runner) && text(proof.device) && text(proof.osBuild))
  validateDevice(proof)
  assert.ok(content(directory, proof.log).toString().trim().length > 0, 'Missing execution log')
  const input = content(directory, proof.input)
  const events = JSON.parse(content(directory, proof.trace))
  assert.ok(Array.isArray(events) && events.length >= 2, 'Missing raw trace')
  const identity = { ...proof, bundleSha256: digest(input) }
  let previous = 0n
  let sequence = 0
  for (const event of events) {
    validateObservation(event, identity)
    assert.ok(event.sequence > sequence && BigInt(event.monotonicNs) >= previous,
      'Duplicate or reordered observations')
    previous = BigInt(event.monotonicNs)
    sequence = event.sequence
  }
  assert.equal(one(events, 'execution-start'), events[0])
  assert.equal(one(events, 'execution-complete'), events.at(-1))
  assert.equal(events.at(-1).data.exit, 0)
  if (proof.check === 'render') {
    validateRender(events)
    nativeViews(directory, proof)
  }
  if (proof.check === 'wordpress') {
    const url = new URL(proof.url)
    assert.equal(url.protocol, 'https:')
    assert.equal(url.pathname, proof.case.endsWith('-blog') ? '/blog/' : '/')
    nativeViews(directory, proof)
    for (const key of ['versions', 'responses']) content(directory, proof[key])
  }
  const attached = {
    performance: ['samples', 'webview', 'native', 'counters'],
    startup: ['samples', 'webview', 'presentation'],
    loadingOrder: ['http', 'reference'],
    ota: ['installation', 'recovery']
  }
  for (const key of attached[proof.check] ?? []) content(directory, proof[key])
  const required = matrix.criteria.filter(row => row.check === proof.check).map(row => row.id)
  exact(proof.criteria, required, proof.check + ' criteria')
  for (const id of required) {
    const details = JSON.parse(content(directory, proof.criteria[id]))
    assert.equal(details.id, id)
    assert.equal(details.sha, expected.sha)
    assert.equal(details.status, 'PASS')
    assert.ok(Number.isSafeInteger(details.assertions) && details.assertions > 0, id + ' no assertions')
    assert.ok(Array.isArray(details.observations) && details.observations.length > 0, id + ' no observations')
    for (const index of details.observations) {
      assert.ok(events.some(event => event.sequence === index &&
        !['execution-start', 'execution-complete'].includes(event.type)), id + ' missing raw event')
    }
    if (id === 'conformance.pinned-wpt') validateStandards(details, 'wpt')
    if (id === 'conformance.pinned-test262') validateStandards(details, 'test262')
  }
  return identity.bundleSha256
}

export function validateMatrix(directory, result, expected) {
  assert.ok(matrix.platforms.includes(expected.platform) && fullStages.includes(expected.stage))
  assert.match(expected.sha, /^[a-f0-9]{40}$/)
  for (const key of ['stage', 'sha', 'platform', 'base', 'head']) {
    assert.equal(result[key], expected[key], 'Mismatched ' + key)
  }
  exact(result.checks, matrix.checks, 'primary checks')
  const traces = []
  const proofs = []
  const hashes = {}
  function checkOne(cell, context) {
    passed(cell, expected.sha, context.check)
    const raw = artifact(directory, cell.evidence)
    const proof = JSON.parse(raw)
    const hash = validateProof(directory, proof, context)
    traces.push(proof.trace.sha256)
    proofs.push(digest(raw))
    return hash
  }
  for (const check of matrix.checks) {
    const cell = result.checks[check]
    const context = { stage: expected.stage, sha: expected.sha, platform: expected.platform, check }
    if (check !== 'wordpress') {
      hashes[check] = checkOne(cell, context)
      continue
    }
    passed(cell, expected.sha, check)
    artifact(directory, cell.evidence)
    exact(cell.cases, matrix.wordpressCases, 'WordPress cases')
    for (const name of matrix.wordpressCases) {
      const site = cell.cases[name]
      passed(site, expected.sha, name)
      artifact(directory, site.evidence)
      exact(site.modes, matrix.wordpressModes, name + ' modes')
      for (const mode of matrix.wordpressModes) {
        checkOne(site.modes[mode], { ...context, case: name, mode })
      }
    }
  }
  unique(traces, 'Raw execution trace')
  unique(proofs, 'Proof')
  return hashes
}
