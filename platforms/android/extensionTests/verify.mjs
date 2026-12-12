import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { digest, validateProof } from '../../../tests/harness/evidence.mjs'
import { provides } from '../../../packages/codegen/src/native/registration.mjs'
import { validateRequirements } from '../../../examples/web/bundle.mjs'

const haptic = 'domport.haptics', android = 'domport.android.probe', ios = 'domport.ios.probe'
const installed = [haptic,haptic,android]
const cases = {
  installed: [installed, 'ok · ok · unavailable · ok'],
  production: [[haptic,haptic], 'ok · ok · unavailable · unavailable'],
  missing: [[], 'unavailable · unavailable · unavailable · unavailable'],
  older: [[android], 'unavailable · unavailable · unavailable · ok'],
  requiredMissing: [[], null],
  requiredOlder: [[], null],
  permission: [[], 'denied · denied · unavailable · denied'],
  policy: [[], 'denied · denied · unavailable · denied'],
  revoke: [installed, 'denied · denied · unavailable · denied'],
  replacement: [installed, 'Check extensions']
}
const forType = (rows,type) => rows.filter(row => row.type === type)
const scenario = (events,key) => events.filter(row => row.data.scenario === key)
const one = (rows,type) => {
  const matches = forType(rows,type)
  assert.equal(matches.length,1,'Expected a single '+type)
  return matches[0]
}
export function verify(events,{sha,stage,platform,runner,out,device,osBuild,model,sdk}) {
  const load = path => readFileSync(join(out,path))
  const json = (path,value) => writeFileSync(join(out,path),JSON.stringify(value,null,2)+'\n')
  const ref = path => ({path,sha256:digest(load(path))})
  const app = load('app.js'), requirements = load('domport.requires.json')
  const manifest = JSON.parse(requirements)
  validateRequirements(manifest)
  assert.equal(events[0].data.manifestSha256,digest(requirements))
  assert.deepEqual([...new Set(events.map(e=>e.data.scenario))],['setup',...Object.keys(cases),'complete'])
  for (const [index,row] of events.entries()) {
    assert.equal(row.sequence,index+1)
    assert.equal(row.sha,sha)
    assert.equal(row.bundleSha256,digest(app))
    assert.equal(row.deviceModel,model)
    assert.equal(row.data.mainThread,true)
    assert.equal(row.surfaceId,'7')
    assert.equal(row.origin,'https://example.test')
  }
  const catalog=JSON.parse(readFileSync('generated/extensions/capability.json'))
  const fixture=JSON.parse(readFileSync('contracts/fixtures/extensions.json'))
  const methods=fixture.contracts.filter(c=>c.targets.includes('android')).map(c=>({
    id:c.id,major:c.major,minor:c.minor,method:c.methods[0].id,
    scope:c.methods[0].scope,thread:c.methods[0].thread,testOnly:c.testOnly??false
  })).sort((a,b)=>a.id.localeCompare(b.id))
  for(const [name,[expected,label]] of Object.entries(cases)){
    const rows=scenario(events,name)
    const registry=one(rows,'registry')
    assert.equal(registry,rows[0])
    const launch=registry.data
    const provided=['missing','requiredMissing'].includes(name)?[]:name==='production'?methods.filter(m=>!m.testOnly):methods
    assert.deepEqual(launch.methods,provided)
    assert.equal(launch.calls,0)
    const altered=['older','requiredOlder','requiredMissing'].includes(name)
    const wanted=structuredClone(manifest)
    if(altered){
      const method=wanted.features.find(f=>f.id===haptic)
      method.required=name!=='older'
      method.minMinor=name==='requiredMissing'?0:1
    }
    assert.deepEqual(JSON.parse(launch.manifest),wanted)
    assert.equal(launch.manifestSha256,digest(launch.manifest))
    if(!altered)assert.equal(launch.manifestSha256,digest(requirements))
    else writeFileSync(join(out,name+'-requires.json'),launch.manifest)
    const calls=forType(rows,'native-call'), results=forType(rows,'native-result')
    assert.deepEqual(calls.map(row=>row.data.capability),expected,name)
    assert.equal(calls.length,results.length)
    const ids=calls.map(e=>e.requestId)
    assert.equal(new Set(ids).size,calls.length)
    for(const [index,call] of calls.entries()){
      const result=results[index]
      assert.equal(result.sequence,call.sequence+1)
      assert.equal(result.generation,call.generation)
      assert.equal(result.requestId,call.requestId)
      const method=methods.find(m=>m.id===call.data.capability)
      assert(method && method.id!==ios)
      assert.equal(call.data.major,method.major)
      assert.equal(call.data.method,method.method)
      assert.equal(call.data.argumentBytes,0)
      assert.equal(result.data.capability,method.id)
      assert.equal(result.data.status,'ok')
      if(method.id===haptic){
        assert.equal(call.data.api,'View.performHapticFeedback')
        assert.equal(result.data.invoked,true)
        assert.equal(result.data.returned,true)
        assert.equal(result.data.event,sdk>=34?26:4)
        assert.equal(result.data.outcome,'ok')
        assert.equal(result.data.payload,'')
        assert(BigInt(result.data.time)>=BigInt(call.monotonicNs) && BigInt(result.data.time)<=BigInt(result.monotonicNs))
      }else{
        assert.equal(call.data.api,'AndroidProbe.ping')
        assert.equal(result.data.probeCount,1)
        assert.equal(result.data.payload,'android')
      }
    }
    if(label===null){
      const blocked=one(rows,'required-blocked')
      assert.equal(blocked.data.retained,true)
      assert.equal(blocked.data.code,'domport.load.-11')
      assert.equal(blocked.data.mounts,1)
      assert.equal(forType(rows,'invoke').length+forType(rows,'js-result').length,0)
    }else{
      const ready=one(rows,'imported'), tap=one(rows,'invoke'), result=one(rows,'js-result')
      assert.equal(ready.data.label,'Check extensions')
      assert.equal(ready.data.calls,0)
      assert.equal(tap.data.access,name==='permission'?2:name==='policy'?0:1)
      assert.equal(result.data.label,label)
      assert.equal(result.data.calls,expected.length)
      assert.equal(result.data.mounts,2)
      assert.equal(result.data.sameButton,name!=='replacement')
      assert(ready.sequence<tap.sequence && tap.sequence<result.sequence)
      assert(calls.every(row=>row.sequence>tap.sequence && row.sequence<result.sequence))
    }
    const delayed = name==='revoke' || name==='replacement'
    const delivered=forType(rows,'delivered')
    assert.deepEqual(delivered.map(e=>e.requestId),delayed?[]:ids)
    for(const [i,row] of delivered.entries()){
      assert.equal(row.data.result,0)
      assert.equal(row.generation,calls[i].generation)
      assert.equal(row.data.operation,calls[i].data.capability===haptic?1:3)
      assert.equal(String(row.data.request),calls[i].requestId)
      assert(row.sequence>results[i].sequence)
    }
    if(delayed){
      const late=one(rows,'late-replies')
      assert.equal(late.data.offered,6)
      assert.equal(late.data.mounts,2)
      assert.equal(late.generation,name==='replacement'?'2':'1')
      assert.equal(late.data.staleTaps,name==='replacement'?1:0)
      if(name==='replacement') assert.equal(forType(rows,'close')[0].data.pending,3)
      else {
        const cancelled=forType(rows,'cancel')
        assert.equal(cancelled.length,calls.length)
        assert(cancelled.every(e=>e.generation===calls[0].generation))
        assert.deepEqual(new Set(cancelled.map(e=>e.requestId)),new Set(ids))
      }
    }
    const end=one(rows,'shutdown')
    assert.equal(end,rows.at(-1))
    assert.equal(end.data.views,0)
    assert.equal(end.data.probes,expected.filter(id=>id===android).length)
    assert.equal(end.data.closes,name==='replacement'?2:1)
    assert.equal(end.data.lateCalls,0)
    assert.equal(end.data.lateReplies,0)
    assert.equal(end.data.replies,delivered.length)
  }
  const live=scenario(events,'installed')
  const slots=live[0].data.methods.map(m=>catalog.contracts.find(c=>c.id===m.id).methods.find(x=>x.id===m.method).slot)
  const native=provides(catalog,'android',slots,{allowTestProbes:true})
  json('domport.provides.json',native)
  const invalid=structuredClone(manifest)
  invalid.features.find(f=>f.id===android).required=true
  assert.throws(()=>validateRequirements(invalid,{provides:[native]}),/ios/)
  const criteria={}
  function criterion(suffix,rows){
    const id='extensions.'+suffix, path=id+'.json'
    assert(rows.length>0)
    json(path,{id,sha,status:'PASS',assertions:rows.length,observations:rows.map(row=>row.sequence)})
    criteria[id]=ref(path)
  }
  criterion('import-only',forType(events,'imported'))
  criterion('lifetime',events.filter(e=>['cancel','late-replies','close'].includes(e.type)))
  criterion('permission',[...scenario(events,'permission'),...scenario(events,'policy')])
  criterion('manifest',[...forType(events,'required-blocked'),live[0]])
  criterion('haptics',live.filter(e=>e.data.capability===haptic))
  criterion('probes',live.filter(e=>e.data.capability===android||e.type==='js-result'))
  criterion('missing-and-older-host',events.filter(e=>['missing','older','requiredMissing','requiredOlder'].includes(e.data.scenario)))
  criterion('denied-and-stale',events.filter(e=>['late-replies','shutdown'].includes(e.type)))
  const identity={sha,stage,platform,check:'extensions'}
  const proof={...identity,runner,device,osBuild,adapter:'android-view',engine:'domport',host:'runtime',
    physical:false,executed:true,exit:0,fallback:false,failed:0,skipped:0,flaky:0,timedOut:0,
    physicalObservation:'NOT RUN',command:['node','platforms/android/extensionTests/run.mjs',...process.argv.slice(2)].join(' '),
    trace:ref('extension-trace.json'),input:ref('app.js'),log:ref('extension.log'),registrations:ref('domport.provides.json'),
    contract:ref('contract.log'),requirements:ref('domport.requires.json'),criteria}
  validateProof(out,proof,identity)
  json('proof.json',proof)
}
