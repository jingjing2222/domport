import assert from 'node:assert/strict'
import { isAbsolute, join } from 'node:path'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { randomBytes } from 'node:crypto'
import { git } from '../harness/log.mjs'
import { artifact, digest, fullStages, matrix, runners, validateProof } from '../harness/evidence.mjs'
import { inspectDevice } from '../e2e/full/devices/index.mjs'
import { Unavailable } from '../e2e/full/devices/identity.mjs'
import { cells, plan, ready } from './plan.mjs'
import { startupProgress } from './progress.mjs'
import { checkTrace, frameStats, timing, verifyRun } from './verify.mjs'
import { materialize, screen } from './assets.mjs'
import { runIOS } from './ios/index.mjs'
import { runAndroid } from './android/control.mjs'
import { verifyIOSRows } from './ios/evidence.mjs'

const save=(dir,name,data)=>{
  const bytes=Buffer.from(JSON.stringify(data)+'\n')
  writeFileSync(join(dir,name),bytes,{mode:0o600,flag:'wx'})
  return {path:name,sha256:digest(bytes)}
}
const ref=(dir,name)=>({path:name,sha256:digest(artifact(dir,name))})
const load=(dir,name)=>JSON.parse(artifact(dir,name))
const key=({sha,stage,platform,physical})=>({sha,stage,platform,physical})
const scenarioId=name=>({
  'bundled-first-install':'bundled','stable-reentry':'stable','new-candidate':'candidate'
})[name]??name

function checkFunctional(rows,schedule,assets) {
  assert.equal(rows.length,schedule.trials.length)
  let count=0
  for(const [index,row] of rows.entries()) {
    const trial=schedule.trials[index]
    assert.deepEqual(row.trial,trial)
    assert.equal(row.sha,schedule.sha)
    assert.equal(row.status,'PASS',row.reason)
    assert.match(row.server.origin,/^https:\/\/127\.0\.0\.1:\d{1,5}$/)
    assert.equal(new URL(row.server.origin).origin,row.server.origin)
    checkTrace(row,assets)
    timing(row,trial,schedule.platform)
    frameStats(row.clock,row.jank)
    if(schedule.platform==='android')assert.equal(row.cleanProfile,true)
    if(trial.host==='domport')count++
  }
  return {status:'PASS',rows:rows.length,observedDocuments:count}
}

function verifyPayloads(assets) {
  assert.equal(assets.payloads.length,4)
  for(let i=1;i<=4;i++){
    const payload=assets.payloads[i-1]
    assert.equal(payload.version,i)
    assert.equal(payload.html,digest(screen(i)),'Benchmark source did not match this checkout')
    assert(Number.isSafeInteger(payload.size)&&payload.size>0)
  }
  assert.match(assets.certificate,/^[0-9a-f]{64}$/)
  assert.equal(assets.channelPath,'/v1/apps/catalog/channels/stable.dpc')
  assert.equal(assets.packagePath,'/v1/releases/'+assets.payloads[1].package+'.dpk')
}

// One hash per cell keeps the file sizes bounded. Replaying an interrupted
// run never splices rows from other launches into a replacement run.
function readTrials(out,record,schedule) {
  const groups=cells(schedule)
  assert.equal(record.samples.length,groups.length)
  return groups.flatMap((trials,index)=>{
    const name='samples/'+index+'.json'
    assert.deepEqual(record.samples[index],ref(out,name))
    const rows=load(out,name)
    assert.equal(rows.length,trials.length)
    return rows
  })
}

export function verifyAndroidRows(out,record,rows) {
  const name='android-trials.jsonl'
  const raw=artifact(out,name)
  assert.deepEqual(record.android,{path:name,sha256:digest(raw)},'Wrong original Android capture')
  let offset=0
  for(const [i,row] of rows.entries()) {
    const next=raw.indexOf(10,offset)
    assert(next>offset,'Incomplete Android capture at row '+i)
    assert.deepEqual(JSON.parse(raw.subarray(offset,next)),row,'Android sample differs from the app at row '+i)
    offset=next+1
  }
  assert.equal(offset,raw.length,'Unexpected Android rows')
  return rows
}

function verifyBuild(build,identity) {
  for(const k of ['binary','archive'])assert.match(build[k],/^[0-9a-f]{64}$/)
  assert.equal(build.count,plan(identity).trials.length)
  assert.equal(build.configuration,'Release')
  assert.equal(build.architecture,'arm64')
  assert.deepEqual(key(build),key(identity))
}

export function reviewStartup(out,identity) {
  const schedule=plan(identity)
  const record=load(out,'record.json')
  assert.deepEqual(key(record),key(identity))
  assert.deepEqual(record.plan,ref(out,'plan.json'))
  assert.deepEqual(load(out,'plan.json'),schedule)
  assert.deepEqual(record.assets,ref(out,'payloads.json'))
  const assets=load(out,'payloads.json')
  verifyPayloads(assets)
  verifyBuild(record.build,identity)
  if(identity.physical){
    const pin=runners[identity.platform].physical
    assert.equal(record.device.physical,true)
    assert.equal(record.device.device,pin.model)
    assert.equal(record.device.osBuild,pin.build??pin.fingerprint)
    assert.equal(record.device.platform,identity.platform)
  }
  const captured=readTrials(out,record,schedule)
  const rows=identity.platform==='ios'?verifyIOSRows({out,schedule,record,rows:captured}):
    verifyAndroidRows(out,record,captured)
  const analysis=verifyRun(rows,identity,assets)
  const functional=checkFunctional(rows,schedule,assets)
  return {record,rows,analysis,functional}
}

function startupProof(out,record,rows,analysis,write=false) {
  assert(record.physical&&analysis.status==='PASS')
  // Rebuild every link from the underlying device samples on a later
  // review, including the mapping from a criterion to its exact trials.
  const attach=(name,data)=>{
    if(write)return save(out,name,data)
    const raw=artifact(out,name)
    assert.deepEqual(JSON.parse(raw),data,'Derived startup evidence differs from device observations in '+name)
    return {path:name,sha256:digest(raw)}
  }
  const {sha,platform,stage,device}=record
  const input=ref(out,'payloads.json')
  const host={sha,runner:record.runner,device:device.device,osBuild:device.osBuild,
    adapter:platform==='ios'?'uikit':'android-view',engine:'domport'}
  const measured=rows.filter(r=>!r.trial.warmup&&r.trial.host==='domport')
  const events=[]
  const add=(type,r,when,data)=>{
    const vm=r.server.events.findLast(e=>e.kind==='vm')
    const complete=r.lifecycle.at(-1)
    events.push({...host,type,bundleSha256:input.sha256,sequence:events.length+1,
      origin:r.trial.scenario.startsWith('url-')?r.server.origin:'https://catalog.test',
      surfaceId:vm.value,generation:String(complete.generation),elementId:null,
      requestId:String(complete.request),monotonicNs:r.clock[when],data})
  }
  add('execution-start',measured[0],'entry',{scope:'measured startup samples'})
  const groups=new Map()
  for(const row of measured) {
    add('startup-response',row,'response',{index:row.trial.index,scenario:row.trial.scenario,
      payload:row.server.payload.html,body:row.clock.body,input:row.clock.input,
      response:row.clock.response,apiWait:row.clock.apiWait})
    const ids=['startup.'+scenarioId(row.trial.scenario),'startup.first-response']
    if(ready(row.trial.scenario))ids.push('startup.ready-local')
    for(const id of ids){
      if(!groups.has(id))groups.set(id,[])
      groups.get(id).push(events.length)
    }
  }
  add('execution-complete',measured.at(-1),'response',{exit:0})
  const criteria={}
  for(const {id} of matrix.criteria.filter(c=>c.check==='startup')){
    const observations=groups.get(id)
    assert(observations?.length>0)
    criteria[id]=attach(id+'.json',{id,sha,status:'PASS',observations,assertions:observations.length})
  }
  const proof={...host,platform,stage,check:'startup',physical:true,host:'runtime',executed:true,exit:0,
    failed:0,skipped:0,flaky:0,timedOut:0,fallback:false,command:record.command,
    input,log:ref(out,'execution.jsonl'),trace:attach('events.json',events),
    samples:ref(out,'record.json'),webview:ref(out,'analysis.json'),
    presentation:attach('presentation.json',measured.map(r=>({
      index:r.trial.index,visible:r.display,clock:{body:r.clock.body,input:r.clock.input,
        inputDispatch:r.clock.inputDispatch,response:r.clock.response}}))),criteria}
  validateProof(out,proof,{platform,stage,sha,check:'startup'})
  if(write)save(out,'proof.json',proof)
  return proof
}

export function validateStartup(out,identity) {
  assert.equal(identity.physical,true)
  const {record,analysis,rows,functional}=reviewStartup(out,identity)
  assert.equal(analysis.status,'PASS')
  assert.deepEqual(load(out,'analysis.json'),analysis)
  assert.deepEqual(load(out,'functional.json'),functional)
  const proof=load(out,'proof.json')
  assert.deepEqual(proof,startupProof(out,record,rows,analysis))
  return proof
}

export async function startup({out,sha,platform,stage,physical=stage!=='integration',onProgress=()=>{}}) {
  assert(stage==='integration'||fullStages.includes(stage))
  assert(stage==='integration'||physical,'Acceptance requires physical hardware')
  assert.equal(git('rev-parse','HEAD'),sha)
  assert.equal(git('status','--porcelain'),'','Startup benchmarks require a clean checkout')
  assert(isAbsolute(out))
  const identity={sha,platform,physical,stage}
  const schedule=plan(identity)
  const groups=cells(schedule)
  const progress=startupProgress(groups,sha,platform)
  mkdirSync(out,{mode:0o700})
  mkdirSync(join(out,'samples'),{mode:0o700})
  const command='node tests/e2e/startup/run.mjs --stage '+stage+' --platform '+platform+' --sha '+sha+
    (physical?' --physical':'')
  const record={...identity,command,runner:process.env.RUNNER??process.platform+'-'+process.arch,
    plan:save(out,'plan.json',schedule),samples:[]}
  const log=(type,data={})=>writeFileSync(join(out,'execution.jsonl'),
    JSON.stringify({type,monotonicNs:String(process.hrtime.bigint()),...identity,...data})+'\n',
    {flag:'a',mode:0o600})
  const result=(status,evidence,extra={})=>{
    const receipt={...identity,status,evidence,...extra}
    save(out,'result.json',receipt)
    return receipt
  }
  log('prepare')
  const work=mkdtempSync(join(tmpdir(),'domport-benchmark-'))
  try {
    if(physical){
      const device=inspectDevice(platform)
      if(!device.available)throw new Unavailable(device.reason)
      record.device=device
    }
    const assets=join(work,'assets')
    const payloads=await materialize(assets,schedule)
    verifyPayloads(payloads)
    record.assets=save(out,'payloads.json',payloads)
    const run=platform==='android'?runAndroid:runIOS
    const built=await run({...identity,out,assets,appId:'dev.domport.startup.r'+randomBytes(16).toString('hex'),
      onRow:progress.onRow,
      onBatch:async rows=>{
        const cell=record.samples.length
        const sample=save(out,'samples/'+cell+'.json',rows)
        progress.finish(rows)
        record.samples.push(sample)
        log('cell',{cell,count:rows.length,failed:rows.filter(r=>r.status!=='PASS').length})
        await onProgress({cell,rows:rows.length,cells:groups.length,sha})
      }})
    assert.equal(git('rev-parse','HEAD'),sha)
    assert.equal(git('status','--porcelain'),'')
    if(platform==='ios')record.ios=built.sources
    else record.android=ref(out,'android-trials.jsonl')
    record.build={...identity,configuration:'Release',architecture:'arm64',
      binary:built.binary,archive:built.archive,count:built.count}
    save(out,'record.json',record)
    const {analysis,functional,rows}=reviewStartup(out,identity)
    save(out,'analysis.json',analysis)
    save(out,'functional.json',functional)
    log('collected',{functional: functional.status,performance:analysis.status,count:rows.length})
    if(!physical)return result('PASS','functional.json',{smoke:true,acceptance:false,
      performance:'BLOCKED',reason:'Rehearsal on virtual hardware'})
    if(analysis.status!=='PASS')return result(analysis.status,'analysis.json')
    startupProof(out,record,rows,analysis,true)
    validateStartup(out,identity)
    return result('PASS','proof.json')
  } catch(error){
    const interrupted=progress.interruption(error instanceof Unavailable)
    const {status,completedCells}=interrupted
    const reason=status==='BLOCKED'?'Startup device unavailable at cell '+completedCells:
      'Startup validation or collection failed at cell '+completedCells
    log('incomplete',{...interrupted,reason})
    save(out,'failure.json',{...identity,...interrupted,reason,completed:record.samples})
    return result(status,'failure.json',{reason,acceptance:false})
  } finally {rmSync(work,{recursive:true,force:true})}
}
