import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync,mkdirSync,mkdtempSync,readdirSync,rmSync,symlinkSync,writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname,join } from 'node:path'
import test from 'node:test'
import { matrix } from '../../harness/evidence.mjs'
import { remote,verifyEventHistory,verifyFrameLinks,verifyRemotePair,verifyScriptComparison } from './remote.mjs'

const sha=execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim()
const stage='w13'
function fixture(t) {
  const dir=mkdtempSync(join(tmpdir(),'domport-remote-validation-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const out=join(dir,'ios')
  mkdirSync(out)
  return {dir,settings:{sha,stage,out,platform:'ios',verifyOnly:true}}
}
function save(path,object) {
  mkdirSync(dirname(path),{recursive:true})
  writeFileSync(path,JSON.stringify(object)+'\n',{flag:'wx'})
}

test('unexecuted stages stay explicit and verification starts no device or browser',async t=>{
  const {settings,dir}=fixture(t)
  const {wordpress,loadingOrder}=await remote(settings)
  assert.equal(wordpress.status,'NOT RUN')
  assert.equal(loadingOrder.status,'NOT RUN')
  assert.deepEqual(loadingOrder.sources.S08.command,['node','packages/cli/bin.mjs','sites','--stage',stage,
    '--target','ios','--sha',sha,'--output',join('remote','suites','S08'),'--paired'])
  assert.deepEqual(Object.keys(wordpress.cases),matrix.wordpressCases)
  for(const site of Object.values(wordpress.cases))
    for(const mode of matrix.wordpressModes) assert.equal(site.modes[mode].status,'NOT RUN')
  assert.deepEqual(Object.keys(loadingOrder.sources),['S02','S03','S04','S05','S07','S08'])
  const paired=await verifyRemotePair({sha,stage,ios:settings.out,android:join(dir,'android')})
  assert.equal(paired.status,'NOT RUN')
  assert.deepEqual(readdirSync(settings.out),[])
  assert(!existsSync(join(dir,'android')))
})

test('wrong revision, stage and platform fail closed before execution',async t=>{
  const {settings}=fixture(t)
  await assert.rejects(remote({...settings,sha:'0'.repeat(40)}),/Candidate revision changed/)
  await assert.rejects(remote({...settings,stage:'adhoc'}))
  await assert.rejects(remote({...settings,platform:'shared'}))
  const folder=join(settings.out,'remote','suites')
  save(join(folder,'S06','result.json'),{sha,status:'BLOCKED',stage:'candidate',platform:'ios'})
  save(join(folder,'S07','result.json'),{sha,status:'BLOCKED',stage,platform:'android'})
  save(join(folder,'S08','result.json'),{sha:'0'.repeat(40),status:'BLOCKED',stage,platform:'ios'})
  const {wordpress,loadingOrder}=await remote(settings)
  for (const source of [wordpress.sources.S06,loadingOrder.sources.S07,loadingOrder.sources.S08])
    assert.equal(source.status,'FAIL')
  assert.equal(wordpress.status,'FAIL')
  assert.equal(loadingOrder.status,'FAIL')
  assert(!existsSync(join(settings.out,'remote','index.json')))
})

test('a blocked reference and a missing product keep separate results',async t=>{
  const {settings}=fixture(t)
  const ref=join(settings.out,'remote','suites','S06','result.json')
  save(ref,{sha,stage,platform:'ios',status:'BLOCKED',point:['provision']})
  const checks=await remote(settings)
  assert.equal(checks.wordpress.status,'BLOCKED')
  assert.equal(checks.wordpress.sources.S06.status,'BLOCKED')
  assert.equal(checks.wordpress.sources.S08.status,'NOT RUN')
  assert.equal(checks.loadingOrder.status,'NOT RUN')
  assert(!existsSync(join(settings.out,'remote','index.json')))
})

test('a reference directory cannot escape the OS archive through a link',async t=>{
  const {dir,settings}=fixture(t)
  const outside=join(dir,'outside')
  save(join(outside,'result.json'),{sha,stage,platform:'ios',status:'BLOCKED'})
  const referenceOut=join(settings.out,'external')
  symlinkSync(outside,referenceOut,'dir')
  const checks=await remote({...settings,referenceOut})
  assert.equal(checks.loadingOrder.sources.S07.status,'FAIL')
  assert.equal(checks.wordpress.status,'NOT RUN')
})

test('a partial run is not retried or mistaken for an existing pass',async t=>{
  const {settings}=fixture(t)
  for(const id of ['S02','S03','S04','S05','S06','S07','S08']) {
    const label=['S02','S03','S04'].includes(id)?'shared':'suites'
    mkdirSync(join(settings.out,'remote',label,id),{recursive:true})
  }
  const first=await remote({...settings,verifyOnly:false})
  const repeat=await remote({...settings,verifyOnly:false})
  assert.deepEqual(first,repeat)
  assert.equal(first.loadingOrder.status,'NOT RUN')
  assert.equal(first.wordpress.status,'NOT RUN')
  assert.deepEqual(readdirSync(join(settings.out,'remote','suites')).sort(),['S05','S06','S07','S08'])
  assert.deepEqual(readdirSync(join(settings.out,'remote','shared')).sort(),['S02','S03','S04'])
})

test('a full-stage site receipt must bind the CLI to the measured evidence',async t=>{
  const {settings}=fixture(t)
  const dir=join(settings.out,'remote','suites','S08')
  const identity={sha,stage,platform:'ios',smoke:false}
  save(join(dir,'result.json'),{...identity,status:'PASS',evidence:'observations.json'})
  save(join(dir,'observations.json'),identity)
  for(const forged of [false,true]){
    if (forged) save(join(dir,'sites-cli.json'),{protocol:1,sha,stage,platform:'ios',command:'sites'})
    const checks=await remote(settings)
    assert.equal(checks.wordpress.sources.S08.status,'FAIL')
    assert.equal(checks.loadingOrder.sources.S08.status,'FAIL')
    assert(!existsSync(join(settings.out,'remote','index.json')))
  }
})


// Validator-only controls. Keep async scripts unordered unless a real resource
// barrier or an execution requirement establishes the dependency.
test('script review rejects shuffled events, changed assets and inverted HTTP barriers',()=>{
  const events=['loading','config','classic:123px:false:classic.js','classic-microtask','error:missing',
    'recovered','write-start','written','write-end','dynamic-inline:sync','after-dynamic-inline',
    'insert:first.js:false','insert:last.js:false','insert:natural.js:true','interactive','natural',
    'A:interactive','A-microtask','module:true','B','resumed','DCL','dynamic-A','dynamic-B','complete','load']
  const finished=['index.html','between.mjs','classic.js','held.css','missing.js','b.js',
    'last.js','a.js','first.js','natural.js']
  const references=['chromium','webkit'].map((engine,i)=>({engine,version:['160.0.8195.19','27.2'][i],
    sha256:'7189dd28ea93888880c037e2542467b2dfaaa67bf1eedc6f26f19157b2d6431a',
    events:[...events],finished:[...finished]}))
  const valid={domport:[...events],references}
  references[1].events.splice(16,0,...references[1].events.splice(15,1))
  verifyScriptComparison(valid,events)
  for(const corrupt of [
    record=>record.references[0].events.reverse(),
    record=>record.references[0].sha256='0'.repeat(64),
    record=>record.references[1].finished.reverse(),
    record=>record.references[1].finished.push('held.css'),
    record=>record.domport.reverse()
  ]) {
    const changed=structuredClone(valid)
    corrupt(changed)
    assert.throws(()=>verifyScriptComparison(changed,changed.domport))
  }
})


test('each archived summary event must identify the same presented view and document generation',()=>{
  // An isolated event encoder control. No product verdict is created.
  const address={origin:'https://example.test',path:'/'}
  const node={id:19,native:{attached:true}}
  const page={surface:3,generation:4,request:7,realmGeneration:1,nodes:{label:node},address,
    viewCount:4,revision:8,accessibility:[{named:true}],policy:{grants:0,dispatched:0}}
  const frame={page,label:'home',timeNs:'503',scripting:false}
  const data={label:'home',scripting:false,index:0,address,views:4,revision:8,
    sourceGeneration:1,accessibility:1,grants:0,dispatches:0}
  const event={type:'native-frame',sequence:2,monotonicNs:'503',surfaceId:'3',generation:'4',requestId:'7',
    elementId:'19',origin:address.origin,data}
  const trace=[{type:'execution-start'},event,{type:'execution-complete'}]
  verifyFrameLinks([frame],trace)
  for (const alter of [
    record=>{record.generation='5'},
    record=>{record.monotonicNs='504'},
    record=>{record.sequence++},
    record=>{record.requestId='2'},
    record=>{record.elementId='23'},
    record=>{record.data.sourceGeneration++},
    record=>{record.data.dispatches++},
    record=>{record.data.address.path='/other'},
    record=>{record.data.label='step-1'},
    record=>{record.data.accessibility=0}
  ]) {
    const altered=structuredClone(trace)
    alter(altered[1])
    assert.throws(()=>verifyFrameLinks([frame],altered))
  }
  assert.throws(()=>verifyFrameLinks([frame],trace.slice(1)))
})


test('a native activation belongs to exactly one observed count change',()=>{
  const page={generation:4,nodes:{'#take-step':{id:12}}}
  const frames=[1,2,3,4].map((eventCount,index)=>({page,eventCount,timeNs:String(10*(index+1))}))
  const events=[{type:'present',timeNs:'4'},...[12,24,36].map(timeNs=>({
    type:'activate',timeNs:String(timeNs),id:12,generation:4
  }))]
  verifyEventHistory(frames,events,true)
  const reject=edit=>{
    const state=structuredClone({frames,events})
    edit(state)
    assert.throws(()=>verifyEventHistory(state.frames,state.events,true))
  }
  reject(({events})=>events.push({...events.at(-1),timeNs:'41'}))
  reject(({events})=>{events[2].generation++})
  reject(({events})=>{events[2].id++})
  reject(({events})=>{events[2].timeNs='9'})
  reject(({frames})=>{frames[2].eventCount--})
  reject(({frames})=>{frames[0].eventCount++})
  reject(({frames,events})=>{
    events[2].timeNs='14'
    frames[1].eventCount=3
  })
})
