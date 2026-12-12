import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { validateRequirements } from '../../../examples/web/bundle.mjs'
import { provides } from '../../../packages/codegen/src/native/registration.mjs'
import { digest, validateProof } from '../../../tests/harness/evidence.mjs'
import { json } from '../RuntimeTests/simulator.mjs'

const haptic = 'domport.haptics'
const ios = 'domport.ios.probe'
const android = 'domport.android.probe'
const installed = [haptic, haptic, ios]
const expected = {
  installed: [installed, 'ok · ok · ok · unavailable'],
  production: [[haptic, haptic], 'ok · ok · unavailable · unavailable'],
  missing: [[], 'unavailable · unavailable · unavailable · unavailable'],
  older: [[ios], 'unavailable · unavailable · ok · unavailable'],
  requiredMissing: [[], null],
  requiredOlder: [[], null],
  permission: [[], 'denied · denied · denied · unavailable'],
  policy: [[], 'denied · denied · denied · unavailable'],
  revoke: [installed, 'denied · denied · denied · unavailable'],
  replacement: [installed, 'Check extensions']
}

const matches = (rows, type) => rows.filter(row => row.type === type)
const scenario = (events, key) => events.filter(row => row.data.scenario === key)
function one(rows, type) {
  const hits = matches(rows, type)
  assert.equal(hits.length, 1, 'Missing or duplicate ' + type)
  return hits[0]
}

export function decode(log, device, context) {
  assert.equal(device.modelName, 'iPhone 17 Pro')
  const events = Array.from(log.matchAll(/^DOMPORT_SWIFT_EVENT ([A-Za-z0-9+/=]+)\r?$/gm), ([, value]) => {
    const row = JSON.parse(Buffer.from(value, 'base64'))
    assert.equal(row.deviceModel, 'iPhone18,1')
    assert.equal(row.sha, context.sha)
    assert.equal(row.runner, context.runner)
    assert.equal(row.origin, 'https://example.test')
    assert.equal(row.surfaceId, '7')
    assert.equal(row.data.mainThread, true)
    return { ...row, device: device.modelName }
  })
  assert(events.length > 0, 'Swift test produced no events')
  assert.equal(events[0].type, 'execution-start')
  assert.equal(events.at(-1).type, 'execution-complete')
  for (const [index, row] of events.entries()) assert.equal(row.sequence, index + 1)
  assert.deepEqual([...new Set(events.map(r => r.data.scenario))], ['setup', ...Object.keys(expected), 'complete'])
  return events
}

export function verifyScenarios(events, requirements, out) {
  const catalog = JSON.parse(readFileSync('generated/extensions/capability.json'))
  const fixture = JSON.parse(readFileSync('contracts/fixtures/extensions.json'))
  const methods = fixture.contracts.filter(c => c.targets.includes('ios')).map(c => ({
    id: c.id, major: c.major, minor: c.minor, method: c.methods[0].id,
    scope: c.methods[0].scope, thread: c.methods[0].thread, testOnly: c.testOnly ?? false
  }))
  const manifest = JSON.parse(requirements)
  assert.equal(events[0].data.manifestSha256, digest(requirements))
  const ids = new Set()
  for (const [key, [calls, label]] of Object.entries(expected)) {
    const rows = scenario(events, key)
    const submitted = matches(rows, 'native-call')
    const results = matches(rows, 'native-result')
    assert.deepEqual(submitted.map(e => e.data.capability), calls, key)
    assert.equal(results.length, calls.length)
    for (const [index, row] of submitted.entries()) {
      const method = methods.find(m => m.id === row.data.capability)
      assert(method)
      assert.equal(row.data.api, method.id === haptic ? 'UISelectionFeedbackGenerator.selectionChanged' : 'IosProbe.ping')
      assert.equal(row.data.major, method.major)
      assert.equal(row.data.minor, method.minor)
      assert.equal(row.data.methodId, method.method)
      assert.equal(row.data.scope, method.scope)
      assert.equal(row.data.payloadBytes, 0)
      assert.match(row.requestId, /^[1-9]\d*$/)
      assert(!ids.has(row.requestId))
      ids.add(row.requestId)
      const result = results[index]
      assert.equal(result.sequence, row.sequence + 1)
      assert.equal(result.generation, row.generation)
      assert.equal(result.requestId, row.requestId)
      assert.equal(result.data.status, 'ok')
      assert.equal(result.data.payload, method.id === haptic ? '' : 'ios')
    }
    const launch = rows[0].data
    const supplied = ['missing', 'requiredMissing'].includes(key) ? []
      : key === 'production' ? methods.filter(m => !m.testOnly) : methods
    assert.deepEqual(launch.methods, supplied)
    assert.equal(launch.calls, 0)
    if (['older', 'requiredOlder', 'requiredMissing'].includes(key)) {
      const candidate = structuredClone(manifest)
      const entry = candidate.features.find(f => f.id === haptic)
      entry.required = key !== 'older'
      entry.minMinor = key === 'requiredMissing' ? 0 : 1
      // Swift JSONSerialization writes these manifests with sorted keys.
      assert.equal(launch.manifestSha256, digest(JSON.stringify(candidate)))
      json(join(out, key + '-requires.json'), candidate)
    } else {
      assert.equal(launch.manifestSha256, digest(requirements))
    }
    if (label === null) {
      const rejected = one(rows, 'required-blocked')
      assert.equal(rejected.data.code, 'domport.trustedLoad.-11')
      assert.equal(rejected.data.mounts, 1)
      assert.equal(rejected.data.retained, true)
      assert.equal(matches(rows, 'invoke').length + matches(rows, 'js-result').length, 0)
    } else {
      const imported = one(rows, 'imported')
      const invoke = one(rows, 'invoke')
      const result = one(rows, 'js-result')
      assert.equal(imported.data.label, 'Check extensions')
      assert.equal(invoke.data.access, key === 'permission' ? 2 : key === 'policy' ? 0 : 1)
      assert.equal(result.data.calls, calls.length)
      assert.equal(result.data.label, label)
      assert.equal(result.data.mounts, 2)
      assert(imported.sequence < invoke.sequence && invoke.sequence < result.sequence)
      assert(submitted.every(row => row.sequence > invoke.sequence && row.sequence < result.sequence))
    }
    if (key === 'revoke' || key === 'replacement') {
      const late = one(rows, 'late-replies')
      assert.equal(late.data.offered, 6)
      assert.equal(late.data.mounts, 2)
      if (key === 'replacement') {
        assert.equal(late.data.staleTaps, 1)
        assert.equal(late.generation, '2')
        assert.equal(matches(rows, 'close')[0].data.pending, 3)
        assert(matches(rows, 'close')[0].sequence < late.sequence)
      } else {
        assert.equal(late.data.cancellations, 3)
        assert.deepEqual(new Set(matches(rows, 'cancel').map(e => e.requestId)),
          new Set(submitted.map(e => e.requestId)))
      }
    }
    const shutdown = one(rows, 'shutdown')
    assert.equal(shutdown, rows.at(-1))
    assert.equal(shutdown.data.lateReplies, 0)
    assert.equal(shutdown.data.lateCalls, 0)
    assert.equal(shutdown.data.closes, key === 'replacement' ? 2 : 1)
  }
  const registered = scenario(events, 'installed')[0].data.methods
  const slots = registered.map(m => catalog.contracts.find(c => c.id === m.id).methods.find(x => x.id === m.method).slot)
  const native = provides(catalog, 'ios', slots, { allowTestProbes: true })
  json(join(out, 'domport.provides.json'), native)
  validateRequirements(manifest)
  const invalid = structuredClone(manifest)
  invalid.features.find(f => f.id === ios).required = true
  assert.throws(() => validateRequirements(invalid, { provides: [native] }), /android/)
  assert(!registered.some(m => m.id === android))
  const lines = registered.map(m => ['register', m.id, m.major, m.minor, m.method, m.scope])
  for (const row of matches(scenario(events, 'installed'), 'native-result')) {
    lines.push(['delivered', row.data.capability, row.requestId, row.data.payload])
  }
  return lines.map(columns => columns.join('\t')).join('\n') + '\n'
}

export function proofFor(events, { sha, runner, stage, platform, out }) {
  const ref = path => ({ path, sha256: digest(readFileSync(join(out, path))) })
  const criteria = {}
  function criterion(id, rows) {
    id = 'extensions.' + id
    assert(rows.length > 0)
    const observations = rows.map(row => row.sequence)
    const path = id + '.json'
    // Every referenced event was checked against the actual scenario above.
    json(join(out, path), { id, sha, status: 'PASS', assertions: rows.length, observations })
    criteria[id] = ref(path)
  }
  const live = scenario(events, 'installed')
  criterion('import-only', matches(events, 'imported'))
  criterion('lifetime', events.filter(e => ['cancel', 'late-replies', 'close'].includes(e.type)))
  criterion('permission', [...scenario(events, 'permission'), ...scenario(events, 'policy')])
  criterion('manifest', [...matches(events, 'required-blocked'), live[0]])
  criterion('haptics', live.filter(e => e.data.capability === haptic))
  criterion('probes', live.filter(e => e.data.capability === ios || e.type === 'js-result'))
  criterion('missing-and-older-host', events.filter(e => ['missing', 'older', 'requiredMissing', 'requiredOlder']
    .includes(e.data.scenario)))
  criterion('denied-and-stale', events.filter(e => ['late-replies', 'shutdown'].includes(e.type)))
  const identity = { sha, stage, platform, check: 'extensions' }
  const proof = {
    ...identity, runner, device: events[0].device, osBuild: events[0].osBuild, adapter: 'uikit',
    engine: 'domport', host: 'runtime', physical: false, executed: true, exit: 0, fallback: false,
    failed: 0, skipped: 0, flaky: 0, timedOut: 0, physicalObservation: 'NOT RUN',
    command: ['node', 'platforms/ios/ExtensionTests/run.mjs', ...process.argv.slice(2)].join(' '),
    trace: ref('extension-trace.json'), input: ref('app.js'), log: ref('extension.log'),
    registrations: ref('domport.provides.json'), contract: ref('contract.log'),
    requirements: ref('domport.requires.json'), criteria
  }
  validateProof(out, proof, identity)
  json(join(out, 'proof.json'), proof)
  return proof
}
