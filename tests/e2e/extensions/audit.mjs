import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { bundle, validateRequirements } from '../../../examples/web/bundle.mjs'
import { digest, fixtures, validateProof } from '../../harness/evidence.mjs'

export const json = path => JSON.parse(readFileSync(path))
const haptic = 'domport.haptics'
const probe = os => 'domport.' + os + '.probe'
const scenarios = ['installed','production','missing','older','requiredMissing',
  'requiredOlder','permission','policy','revoke','replacement']
const initial = 'Check extensions'
const systems = ['ios','android']
const methods = [haptic,haptic,...systems.map(probe)]
const variant = name => ['older','requiredMissing','requiredOlder'].includes(name)
  ? name + '-requires.json' : 'domport.requires.json'

export async function commonBundle() {
  for (const key of ['extensions.ts','extensions.json']) {
    assert.equal(digest(readFileSync('contracts/fixtures/' + key)), fixtures[key])
  }
  const app = await bundle('examples/web/extensions.ts')
  const assets = 'examples/web/assets/extensions/'
  assert.deepEqual(Buffer.from(app.code), readFileSync(assets + 'app.js'))
  assert.deepEqual(app.manifest, readFileSync(assets + 'domport.requires.json'))
  assert.deepEqual(app.requirements, { format: 1, features: [...new Set(methods)].sort().map(id => ({
    id, major: 1, minMinor: 0, methods: [1], required: false
  })) })
  return app
}

function expectedHost(platform, name) {
  const ids = ['missing','requiredMissing'].includes(name) ? [] :
    name === 'production' ? [haptic] : [haptic,probe(platform)]
  return ids.sort().map(id => ({
    id, major: 1, minor: 0, method: 1, scope: id === haptic ? 'haptics.selection' : 'probe.ping',
    testOnly: id !== haptic, thread: 'ui'
  }))
}

function registration(platform, name) {
  return { format: 1, target: platform,
    features: expectedHost(platform,name).map(({id,major,minor,method}) => ({id,major,minor,methods:[method]})) }
}

function expectedManifest(requirements, name) {
  const copy = structuredClone(requirements)
  const f = copy.features.find(f => f.id === haptic)
  f.required = name.startsWith('required')
  f.minMinor = ['older','requiredOlder'].includes(name) ? 1 : 0
  return copy
}

// Consume every event exactly once. A late or foreign call cannot disappear
// behind an otherwise correct final label or matching aggregate call count.
export function audit(rows, ctx) {
  const {platform,sha,hash,manifests} = ctx
  const android = platform === 'android'
  let index = 0
  const requests = new Set()
  const take = (scenario,type,generation) => {
    const row = rows[index++]
    assert.ok(row, 'Missing ' + type)
    assert.equal(row.sequence,index)
    assert.equal(row.sha,sha)
    assert.equal(row.bundleSha256,hash)
    assert.equal(row.engine,'domport')
    assert.equal(row.adapter,android ? 'android-view' : 'uikit')
    assert.equal(row.origin,'https://example.test')
    assert.equal(row.data.mainThread,true)
    assert.equal(row.data.scenario,scenario)
    assert.equal(row.type,type,scenario + ' expected ' + type)
    if (generation) assert.equal(row.generation,String(generation))
    return row
  }
  take('setup','execution-start')
  const report = {}
  for (const name of scenarios) {
    const blocked = name.startsWith('required')
    const replaced = name === 'replacement'
    const revoked = name === 'revoke'
    const denied = ['permission','policy'].includes(name)
    const available = expectedHost(platform,name)
    const supports = id => available.some(f => f.id === id && (id !== haptic || name !== 'older'))
    const invoke = denied || blocked ? [] : methods.filter(supports)
    const label = replaced ? initial : methods.map(id => !supports(id) ? 'unavailable' :
      denied || revoked ? 'denied' : 'ok').join(' · ')
    const step = (type, generation = 1) => take(name,type,generation)
    const first = step(android ? 'registry' : blocked ? 'required-blocked' : 'imported')
    const config = first.data
    assert.equal(config.calls,0)
    assert.equal(config.manifestSha256,manifests[variant(name)])
    if (android) assert.equal(digest(config.manifest),config.manifestSha256)
    assert.deepEqual([...config.methods].sort((a,b) => a.id.localeCompare(b.id)),available)
    const entry = android ? step(blocked ? 'required-blocked' : 'imported').data : config
    if (blocked) {
      assert.match(entry.code,/\.-11$/)
      assert.equal(entry.retained,true)
      assert.equal(entry.mounts,1)
    } else {
      assert.equal(entry.label,initial)
      assert.equal(entry.calls,0)
      assert.equal(step('invoke').data.access, name === 'permission' ? 2 : name === 'policy' ? 0 : 1)
    }
    const ids = []
    for (const capability of invoke) {
      const call = step('native-call')
      const id = call.requestId
      assert.match(id,/^[1-9][0-9]*$/)
      assert(!requests.has(id),'Reused invocation ID')
      requests.add(id)
      ids.push(id)
      const haptics = capability === haptic
      const api = haptics ? android ? 'View.performHapticFeedback' : 'UISelectionFeedbackGenerator.selectionChanged'
        : android ? 'AndroidProbe.ping' : 'IosProbe.ping'
      assert.equal(call.data.capability,capability)
      assert.equal(call.data.api,api)
      assert.equal(call.data.major,1)
      assert.equal(android ? call.data.method : call.data.methodId,1)
      assert.equal(android ? call.data.argumentBytes : call.data.payloadBytes,0)
      const result = step('native-result')
      assert.equal(result.requestId,id)
      assert.equal(result.data.capability,capability)
      assert.equal(result.data.status,'ok')
      assert.equal(result.data.payload,haptics ? '' : platform)
      if (android && haptics) {
        assert.equal(result.data.invoked,true)
        assert.equal(typeof result.data.returned,'boolean')
        assert.equal(result.data.event,26)
        assert.ok(BigInt(result.data.time)>0n)
        assert.equal(result.data.outcome,'ok')
      }
    }
    const replied = !revoked && !replaced
    if (android && replied) {
      for (const id of ids) {
        const delivery = step('delivered')
        assert.equal(delivery.requestId,id)
        assert.equal(delivery.data.result,0)
      }
    }
    if (revoked) assert.deepEqual(ids.map(() => step('cancel').requestId).sort(),[...ids].sort())
    if (replaced) assert.equal(step('close').data.pending,3)
    const generation = replaced ? 2 : 1
    const late = () => {
      if (replied) return
      const event = step('late-replies',generation).data
      assert.equal(event.offered,ids.length * 2)
      assert.equal(event.staleTaps,replaced ? 1 : 0)
      assert.equal(event.mounts,2)
    }
    if (!android) late()
    if (!blocked) {
      const js = step('js-result',generation).data
      assert.equal(js.label,label)
      assert.equal(js.calls,ids.length)
      assert.equal(js.mounts,2)
    }
    if (android) late()
    assert.equal(step('close',generation).data.pending,0)
    const shutdown = step('shutdown',generation).data
    assert.equal(shutdown.closes,generation)
    assert.equal(shutdown.lateReplies,0)
    assert.equal(shutdown.lateCalls,0)
    if (android) {
      assert.equal(shutdown.views,0)
      assert.equal(shutdown.replies,replied ? ids.length : 0)
    }
    report[name] = { blocked, calls: invoke, label: blocked ? null : label, closes: generation,
      staleOffers: replied ? 0 : ids.length * 2, afterShutdown: shutdown.lateCalls + shutdown.lateReplies }
  }
  assert.equal(take('complete','execution-complete').data.exit,0)
  assert.equal(rows.length,index)
  return report
}

function challenge(events,ctx) {
  const rejected = []
  function reject(reason,scenario,type,edit) {
    const clone = structuredClone(events)
    const i = clone.findIndex(row => row.data.scenario === scenario && row.type === type)
    assert(i >= 0)
    edit(clone[i],i,clone)
    // Insertions and removals must fail for their semantics even if renumbered.
    clone.forEach((row,j) => { row.sequence = j+1 })
    assert.throws(() => audit(clone,ctx),assert.AssertionError,reason)
    rejected.push(reason)
  }
  const transplant = (scenario,type) => structuredClone(events.find(r => r.data.scenario === scenario && r.type === type))
  const forbidden = (row,i,rows) => {
    const call = transplant('installed','native-call')
    call.data.scenario = row.data.scenario
    call.requestId = '700'
    rows.splice(i+1,0,call)
  }
  reject('changed-bundle','installed','imported',row => { row.bundleSha256 = '0'.repeat(64) })
  reject('injected-host','installed','imported',row => { row.engine = 'mock' })
  reject('wrong-thread','installed','native-call',row => { row.data.mainThread = false })
  reject('import-side-effect','installed','imported',row => { row.data.calls = 1 })
  reject('foreign-probe','installed','native-call',row => { row.data.capability = probe(ctx.platform === 'ios' ? 'android' : 'ios') })
  reject('wrong-native-api','installed','native-call',row => { row.data.api = 'test.haptics' })
  reject('wrong-method','installed','native-call',row => { row.data[ctx.platform === 'ios' ? 'methodId' : 'method'] = 2 })
  reject('duplicate-call','installed','native-call',forbidden)
  reject('missing-haptics','installed','native-call',(_,i,rows) => rows.splice(i,2))
  reject('missing-probe','installed','js-result',(_,i,rows) => {
    const j = rows.findIndex(row => row.type === 'native-call' && row.data.capability === probe(ctx.platform))
    assert(j>0 && j<i)
    rows.splice(j,2)
  })
  reject('mismatched-reply','installed','native-result',row => { row.requestId = '700' })
  reject('fake-unavailability','production','js-result',row => { row.data.label = 'unavailable' })
  reject('missing-optional-execution','missing','invoke',(_,i,rows) => rows.splice(i,1))
  reject('incompatible-dispatch','older','invoke',forbidden)
  reject('entered-required-missing','requiredMissing','required-blocked',row => { row.type = 'imported' })
  reject('replaced-on-required-error','requiredOlder','required-blocked',row => { row.data.retained = false })
  reject('permission-bypass','permission','invoke',forbidden)
  reject('policy-bypass','policy','invoke',forbidden)
  reject('lost-cancellation','revoke','cancel',(_,i,rows) => rows.splice(i,1))
  reject('repeated-generation','replacement','js-result',row => { row.generation = '1' })
  reject('stale-reply','replacement','late-replies',row => { row.data.mounts++ })
  reject('post-close-call','replacement','shutdown',forbidden)
  reject('post-close-reply','replacement','shutdown',row => { row.data.lateReplies++ })
  return rejected
}

export function inspect(dir,identity,app) {
  const {platform,sha,stage} = identity
  const file = name => join(dir,name)
  assert.deepEqual(json(file('result.json')),{sha,status:'PASS',evidence:'observations.json'})
  const proof = json(file('proof.json'))
  validateProof(dir,proof,{platform,sha,stage,check:'extensions'})
  assert.equal(proof.physicalObservation,'NOT RUN')
  assert.deepEqual(readFileSync(file('app.js')),Buffer.from(app.code))
  assert.deepEqual(readFileSync(file(variant('installed'))),app.manifest)
  const provides = json(file('domport.provides.json'))
  assert.deepEqual(provides,registration(platform,'installed'))
  const manifests = {}
  for (const name of scenarios) {
    const key = variant(name)
    const manifest = json(file(key))
    assert.deepEqual(manifest,expectedManifest(app.requirements,name))
    // Swift preserves a pretty-printed artifact and sends compact sorted
    // variants. The unmodified application manifest stays byte-identical.
    manifests[key] = digest(key === 'domport.requires.json' ? app.manifest : JSON.stringify(manifest))
    const check = () => validateRequirements(manifest,{targets:[platform],provides:[registration(platform,name)]})
    if (name.startsWith('required')) assert.throws(check,/Missing required contract/)
    else check()
  }
  const events = json(file('extension-trace.json'))
  const ctx = {platform,sha,hash:app.sha256,manifests}
  const cases = audit(events,ctx)
  const rejected = challenge(events,ctx)
  return {platform,sha,stage,bundle:app.sha256,manifests,provides,cases,rejected,
    device:proof.device,osBuild:proof.osBuild,physicalObservation:proof.physicalObservation}
}

export function compare(directories,sha,app) {
  const results = systems.map(platform => {
    const out = directories[platform]
    const proof = json(join(out,'proof.json'))
    const identity = {sha,platform,stage:proof.stage,check:'extensions'}
    assert.deepEqual(json(join(out,'result.json')),{sha,status:'PASS',evidence:'proof.json'})
    validateProof(out,proof,identity)
    const result = inspect(join(out,'native'),identity,app)
    assert.deepEqual(result,json(join(out,'audit.json')))
    assert.equal(proof.audit.sha256,digest(readFileSync(join(out,'audit.json'))))
    assert.equal(proof.trace.path,'native/extension-trace.json')
    assert.equal(proof.input.path,'native/app.js')
    return result
  })
  const [ios,android] = results
  assert.equal(ios.stage,android.stage)
  assert.equal(ios.bundle,android.bundle)
  assert.deepEqual(ios.manifests,android.manifests)
  const both = {targets:systems,provides:results.map(r => r.provides)}
  validateRequirements(app.requirements,both)
  validateRequirements(expectedManifest(app.requirements,'requiredMissing'),both)
  for (const platform of systems) {
    const oneOS = structuredClone(app.requirements)
    oneOS.features.find(f => f.id === probe(platform)).required = true
    assert.throws(() => validateRequirements(oneOS,both),/Missing required contract/)
  }
  const badMethod = structuredClone(app.requirements)
  badMethod.features.find(f => f.id === haptic).methods = [99]
  assert.throws(() => validateRequirements(badMethod,both),/Invalid requirement/)
  return {sha,status:'PASS',bundle:app.sha256,results}
}
