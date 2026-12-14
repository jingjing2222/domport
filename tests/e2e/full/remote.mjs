import assert from 'node:assert/strict'
import { execFileSync,spawnSync } from 'node:child_process'
import { closeSync,existsSync,mkdirSync,openSync,readFileSync,realpathSync,writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname,isAbsolute,join,relative,resolve,sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { artifact,digest,fullStages,matrix,runners,validateProof } from '../../harness/evidence.mjs'
import { colorCount } from '../../sites/plain/frame.mjs'
import { lifecyclePhases, verifyLifecycleArchive } from '../../lifecycle/verify.mjs'
import { assertScrollWindow } from '../remote/scroll-window.mjs'
import { verifyHTTP,verifyWalk } from '../wordpress/verify.mjs'
import { marker,scenarios } from '../../ordering/probes.mjs'
import { check as checkScriptOrder } from '../../script-order/reference.mjs'
import { negativeChecks,validate } from '../../ordering/validate.mjs'

const root=fileURLToPath(new URL('../../../',import.meta.url))
const browsers=JSON.parse(readFileSync(join(root,'contracts/matrix/browsers.json')))
const commands={
  S02:'streaming', S03:'resources', S04:'script-order', S05:'lifecycle',
  S06:'sites/wordpress', S07:'ordering', S08:'e2e/remote'
}
const suites=Object.keys(commands)
const shared=['S02','S03','S04']
const expectedAdapter = platform=>platform==='ios'?'uikit':'android-view'
const inside=(parent,child)=>{
  const path=relative(parent,child)
  return path && !isAbsolute(path) && path!=='..' && !path.startsWith('..'+sep)
}
function confined(out,path) {
  assert(inside(out,resolve(path)))
  if (!existsSync(out)) return
  let parent=path
  while(!existsSync(parent)) parent=dirname(parent)
  const canonical=realpathSync(out),resolved=realpathSync(parent)
  assert(resolved===canonical || inside(canonical,resolved),'Outside evidence root')
}
const proofFile=(out,ref)=>{
  const bytes=artifact(out,ref.path)
  assert.equal(digest(bytes),ref.sha256,'Changed evidence '+ref.path)
  return JSON.parse(bytes)
}
const exact=(keys,values)=>assert.deepEqual(Object.keys(values).sort(),[...keys].sort())
const read=(out,path)=>JSON.parse(artifact(out,path))
const detail=error=>{
  const code=error?.code ?? error?.name ?? 'Unknown failure'
  const line=/remote\.mjs:(\d+):/.exec(error?.stack)?.[1]
  return line?code+' at remote.mjs line '+line:code
}
const missing=({status})=>status!=='PASS'
const identity=({stage,sha,platform})=>({stage,sha,platform})

export function store(out,path,bytes,verifyOnly=false) {
  const target=resolve(out,path)
  confined(out,target)
  if (!verifyOnly) mkdirSync(dirname(target),{recursive:true})
  // A shared suite writes execution.json beside result.json. Its parent
  // may equal the canonical suite root. The target must still be below it.
  const canonical=realpathSync(out),parent=realpathSync(dirname(target))
  assert(parent===canonical || inside(canonical,parent),'Outside evidence root')
  if (existsSync(target)) {
    assert.equal(digest(artifact(out,path)),digest(bytes),'Conflicting checkpoint '+path)
  } else {
    assert(!verifyOnly,'Missing checkpoint '+path)
    writeFileSync(target,bytes,{flag:'wx',mode:0o600})
  }
  return {path,sha256:digest(bytes)}
}
const save=(out,path,object,verifyOnly)=>store(out,path,Buffer.from(JSON.stringify(object)+'\n'),verifyOnly)
const ref=(out,path)=>({path,sha256:digest(artifact(out,path))})
const index=({out,verifyOnly},path,object)=>save(out,'remote/'+path+'.json',object,verifyOnly)

function portRoot(settings,id) {
  const {out,sharedOut,siteOut,referenceOut}=settings
  if (shared.includes(id)) return join(settings.verifyOnly || !sharedOut ? join(out,'remote','shared') : sharedOut,id)
  if (id==='S08' && siteOut) return siteOut
  if (id==='S07' && referenceOut) return referenceOut
  return join(out,'remote','suites',id)
}

function checkTarget(id,platform) {
  const available=(cmd,args)=>spawnSync(cmd,args,{stdio:'ignore',timeout:15000}).status===0
  if (['S04','S06','S07'].includes(id)) {
    if (process.platform!=='darwin') return 'Requires pinned reference browsers'
    const cache=process.env.PLAYWRIGHT_BROWSERS_PATH ?? join(homedir(),'Library/Caches/ms-playwright')
    for(const engine of Object.values(browsers.engines))
      for (const file of Object.keys(engine.sha256))
        if (!existsSync(join(cache,file))) return 'Missing pinned reference browser'
  }
  if (shared.includes(id)) {
    if (!available('cargo',['--version'])) return 'Missing Rust toolchain'
    return
  }
  if (platform==='android' && !/^emulator-\d+$/.test(process.env.ANDROID_SERIAL ?? ''))
    return 'Missing dedicated Android emulator'
  if (platform==='android' && !available('adb',['-s',process.env.ANDROID_SERIAL,'get-state']))
    return 'Dedicated Android emulator offline'
  if (platform==='ios' && (process.platform!=='darwin' || !available('xcrun',['--find','simctl'])))
    return 'Requires a macOS simulator runner'
  if (['S07','S08'].includes(id) && !/^[0-9a-f-]{36}$/i.test(process.env.DOMPORT_SIMULATOR ?? '') && platform==='ios')
    return 'Missing dedicated iOS simulator'
  if (['S06','S08'].includes(id) &&
      spawnSync('docker',['info'],{timeout:30000,stdio:'ignore'}).status!==0) return 'WordPress requires Docker'
}

// Exercise the same partial order during archive review. Independent downloads
// can finish in a different order, but each held response has a fixed barrier.
export function verifyScriptComparison(comparison,observed) {
  assert.deepEqual(comparison.domport,observed)
  checkScriptOrder(observed)
  const source=digest(Buffer.concat(['reference.html','assets.json'].map(file=>
    readFileSync(join(root,'tests/script-order',file)))))
  assert.deepEqual(comparison.references.map(r=>r.engine),['chromium','webkit'])
  for(const browser of comparison.references) {
    assert.equal(browser.version,browsers.engines[browser.engine].version)
    assert.equal(browser.sha256,source,'Script fixture changed')
    checkScriptOrder(browser.events)
    assert.deepEqual(browser.events.toSorted(),observed.toSorted())
    const {finished}=browser
    for(const [first,last] of [['classic.js','held.css'],['b.js','a.js'],['last.js','first.js']]) {
      for(const file of [first,last]) assert.equal(finished.filter(name=>name===file).length,1,'Missing or repeated '+file)
      assert(finished.indexOf(first)<finished.indexOf(last),'Invalid HTTP barrier '+first+' before '+last)
    }
  }
}

// Each suite owns a unique directory. Resume only complete receipts matching
// this build. A partial run cannot silently turn into another attempt.
function collectSuite(settings,id) {
  const {sha,stage,out}=settings
  const platform=shared.includes(id)?'shared':settings.platform
  const dir=portRoot(settings,id)
  const file='tests/'+commands[id]+'/run.mjs'
  const record={id,sha,stage,platform}
  assert(isAbsolute(dir))
  if (!shared.includes(id) || !settings.sharedOut || settings.verifyOnly) {
    confined(out,dir)
  }
  const result=join(dir,'result.json')
  // Accept earlier direct development captures only when explicitly imported.
  // Every fresh website run and every full-stage proof must use the public CLI.
  const directSite=id==='S08' && stage==='integration' && settings.siteOut && existsSync(result) &&
    !existsSync(join(dir,'sites-cli.json'))
  const throughCLI=id==='S08' && !directSite
  const args=throughCLI
    ? ['packages/cli/bin.mjs','sites','--stage',stage,'--target',platform,'--sha',sha,'--output',dir,'--paired']
    : [file,'--stage',stage,'--platform',platform,'--sha',sha,'--out',dir]
  if (directSite) args.push('--paired')
  record.command=['node',...args.map(arg=>arg===dir?relative(out,dir):arg)]
  let executed=false,exit
  if (!existsSync(result)) {
    if (settings.verifyOnly) return {...record,status:'NOT RUN',reason:'Unexecuted suite'}
    if (existsSync(dir)) return {...record,status:'NOT RUN',reason:'Incomplete suite directory'}
    if (!existsSync(join(root,file))) return {...record,status:'NOT RUN',reason:'Missing suite entry'}
    if (throughCLI && !existsSync(join(root,'packages/cli/sites.js')))
      return {...record,status:'NOT RUN',reason:'Missing website CLI'}
    const reason=checkTarget(id,platform)
    if (reason) return {...record,status:'BLOCKED',reason}
    mkdirSync(dirname(dir),{recursive:true})
    const log=dir+'.runner.log'
    if (existsSync(log)) return {...record,status:'NOT RUN',reason:'Suite already started without a receipt'}
    const fd=openSync(log,'wx',0o600)
    try {
      const runner=spawnSync(process.execPath,args,{cwd:root,stdio:['ignore',fd,fd]})
      if (runner.error || !existsSync(result))
        return {...record,status:runner.error?.code==='ENOENT'?'BLOCKED':'FAIL',
          exit:runner.status,reason:runner.error?detail(runner.error):'No result after suite execution'}
      exit=runner.status
      executed=true
    } finally { closeSync(fd) }
  }
  if (!shared.includes(id) || !settings.sharedOut || settings.verifyOnly) assert(inside(out,realpathSync(dir)))
  const runnerResult=read(dir,'result.json')
  assert.equal(runnerResult.sha,sha,'Stale suite '+id)
  if (runnerResult.platform!==undefined) assert.equal(runnerResult.platform,platform)
  if (runnerResult.stage!==undefined) assert.equal(runnerResult.stage,stage)
  const local=shared.includes(id)?join('remote','shared',id):relative(out,dir)
  const attach=path=>{
    const name=join(local,path)
    return shared.includes(id)?store(out,name,artifact(dir,path),settings.verifyOnly):ref(out,name)
  }
  record.result=attach('result.json')
  if (runnerResult.status!=='PASS') {
    assert(['FAIL','BLOCKED','NOT RUN'].includes(runnerResult.status))
    return {...record,status:runnerResult.status,reason:runnerResult.phase ?? runnerResult.point ?? 'Suite declined'}
  }
  assert(!executed || exit===0)
  record.exit=0
  record.evidence=attach(runnerResult.evidence)
  record.directory=local
  if (shared.includes(id)) {
    const log=artifact(out,record.evidence.path).toString()
    assert(log.startsWith(sha+'\n'))
    const match=/test result: ok\. (\d+) passed; 0 failed; 0 ignored;/.exec(log)
    const minimum={S02:14,S03:16,S04:14}[id]
    assert(Number(match?.[1])>=minimum,'Missing mandatory checks in '+id)
    record.passed=Number(match[1])
    if (id==='S02') {
      assert.match(log,/before EOF: \/signal\/123\/loading/)
      record.splits=Number(log.match(/passed (\d+) two-part schedules and a bytewise response/)?.[1])
      assert(record.splits>=400)
    } else if (id==='S03') {
      for(const pattern of [/Two security-matched preloads reused/,/Applied width 123 and imported height 47/,
        /nested import, exact preload reuse and ETag 304 verified/,/Live HTTP cross-origin request denied/,
        /width_density_picture_reselection/]) assert.match(log,pattern)
    } else {
      assert.match(log,/Live HTTP module graph, strict-dynamic CSP, SRI refusal/)
      record.comparison=attach('comparison.json')
      const comparison=proofFile(out,record.comparison)
      verifyScriptComparison(comparison,JSON.parse(log.match(/S04 differential (.+)/)[1]))
    }
    // The shared Rust suites predate stage- and platform-bound receipts.
    // Only the process that ran them can bind their log to this stage.
    if (executed) save(dir,'execution.json',{...identity(record),id,command:record.command,
      result:record.result.sha256,log:record.evidence.sha256,comparison:record.comparison?.sha256})
    record.execution=attach('execution.json')
    const execution=proofFile(out,record.execution)
    assert.deepEqual(identity(execution),identity(record))
    assert.equal(execution.id,id)
    assert.equal(execution.result,record.result.sha256)
    assert.equal(execution.log,record.evidence.sha256)
    assert.equal(execution.comparison,record.comparison?.sha256)
    assert.deepEqual(execution.command.slice(0,-1),record.command.slice(0,-1))
    record.command=execution.command
  } else {
    const data=proofFile(out,record.evidence)
    assert.deepEqual(identity(data),{sha,stage,platform})
    if (id==='S05') {
      record.http=attach('http.json')
      if (platform==='ios') {
        record.frames=attach('frames.json')
        record.input=attach('input.json')
      } else {
        record.samples=lifecyclePhases(platform).map((_,i)=>attach('frame-'+i+'.json'))
      }
      verifyLifecycleArchive(platform,data,proofFile(out,record.http),platform==='ios' ? {
        frames:proofFile(out,record.frames),input:proofFile(out,record.input)
      } : {samples:record.samples.map(ref=>proofFile(out,ref))})
    }
    if (id==='S06') {
      assert.equal(data.role,'desktop-reference')
      assert.deepEqual(data.browsers,browsers.engines)
      exact(['chromium','webkit'],data.plain)
      record.plain={}
      for (const [engine,probe] of Object.entries(data.plain)) {
        assert.deepEqual(probe.timeline.map(e=>e.event),['chunk','visible','eof'])
        assert(probe.pixels>1000)
        const frame=record.plain[engine]=attach(probe.frame.path)
        assert.equal(frame.sha256,probe.frame.sha256)
        assert.equal(colorCount(artifact(out,frame.path),[36,113,76]),probe.pixels)
      }
    }
    if (id==='S07') {
      assert.equal(data.role,'browser-reference')
      assert.deepEqual(data.enginePins,browsers.engines)
      for (const key of ['chromium','webkit'])
        assert.equal(data.engines[key].version,browsers.engines[key].version)
      if (platform==='ios') {
        const {build,webkit}=runners.ios.simulator
        assert.deepEqual(data.engines.WKWebView.version,{build,webkit})
      } else {
        const system=data.engines.AndroidWebView.version
        const pin=runners.android.avdImages.find(image=>image.fingerprint===system.build)
        assert(pin && system.webview===pin.baseWebView)
      }
    }
    if (id==='S08') {
      assert.equal(runnerResult.smoke,false)
      assert.equal(data.smoke,false,'Hosted smoke cannot pass acceptance')
      if (throughCLI) {
        record.cli=attach('sites-cli.json')
        const receipt=proofFile(out,record.cli)
        assert.deepEqual(receipt,{protocol:1,command:'sites',platform,sha,stage,paired:true,driver:file,
          cliSHA256:digest(readFileSync(join(root,'packages/cli/sites.js'))),
          driverSHA256:digest(readFileSync(join(root,file))),
          resultSHA256:record.result.sha256,evidenceSHA256:record.evidence.sha256})
      }
    }
  }
  return {...record,status:'PASS'}
}

function receipts(records,ids) {
  return Object.fromEntries(ids.map(id=>[id,records[id]]))
}
function result(settings,evidence,sources,extra={}) {
  return {status:'PASS',sha:settings.sha,evidence:evidence.path,sha256:evidence.sha256,sources,...extra}
}
// Bind the compact P06 events back to the unabridged native snapshots.
export function verifyFrameLinks(hierarchy,trace) {
  assert.equal(trace.length,hierarchy.length+2)
  for (const [index,frame] of hierarchy.entries()) {
    const {page,label,scripting,timeNs}=frame
    const row=trace[index+1]
    const first=Object.values(page.nodes).find(node=>node?.native?.attached)
    assert.deepEqual([row.type,row.sequence,row.monotonicNs],['native-frame',index+2,timeNs])
    assert.deepEqual([row.surfaceId,row.generation,row.requestId,row.elementId,row.origin],
      [String(page.surface),String(page.generation),String(page.request),first?String(first.id):null,page.address.origin])
    assert.deepEqual(row.data,{label,scripting,index,address:page.address,views:page.viewCount,
      revision:page.revision,sourceGeneration:page.realmGeneration,accessibility:page.accessibility.length,
      grants:page.policy.grants,dispatches:page.policy.dispatched})
  }
}

export function verifyEventHistory(frames,events,scripting) {
  let prior=0n
  for (const event of events) {
    const time=BigInt(event.timeNs)
    assert(time>=prior,'Reordered native events')
    prior=time
  }
  let count=0
  for (const frame of frames) {
    const n=frame.eventCount
    assert.ok(Number.isSafeInteger(n) && n>=count && n<=events.length)
    if (n) assert(BigInt(events[n-1].timeNs)<=BigInt(frame.timeNs),'Future event on a presented frame')
    if (n<events.length) assert(BigInt(events[n].timeNs)>=BigInt(frame.timeNs),'Missing event on a presented frame')
    count=n
  }
  if (scripting) {
    const first=frames[0].page
    const actions=events.filter(e=>['activate','tap'].includes(e.type) &&
      e.generation===first.generation && e.id===first.nodes['#take-step'].id)
    assert.equal(actions.length,3,'Unexpected number of native block activations')
    for(const [index,event] of actions.entries()) {
      const step=events.indexOf(event)
      assert(step>=frames[index].eventCount && step<frames[index+1].eventCount,
        'Expected one activation between consecutive block observations')
    }
  }
}

// Live and replay can agree on an impossible transfer. Check the public
// fields against the gateway's byte schedule before comparing the two runs.
// These are planned offsets, not measurements of packet arrival times.
const emptyBody=digest(Buffer.alloc(0))
export function verifyWordpressPackets(rows) {
  const routes=new Map()
  for (const {bytes,sha256,schedule,status,capture,method,path,type} of rows) {
    assert(Number.isSafeInteger(bytes) && bytes>=0,'Invalid WordPress body size')
    if (status===304) {
      assert(method==='GET' || method==='HEAD','Unexpected method for a 304 response')
      assert.equal(bytes,0,'A 304 has no response body')
      assert.equal(capture.conditional,true,'A 304 requires a validator')
    }
    assert.equal(sha256===emptyBody,bytes===0,'WordPress empty body digest mismatch')
    const chunkSize=16384
    assert.equal(schedule.length,Math.ceil(bytes/chunkSize),'Incorrect WordPress chunk count')
    for (const [i,chunk] of schedule.entries()) {
      const offset=i*chunkSize
      assert.equal(chunk.offset,offset,'Incorrect WordPress chunk offset')
      assert.equal(chunk.size,Math.min(chunkSize,bytes-offset),'Incorrect WordPress chunk size')
      assert.equal(chunk.atMs,2*i,'Incorrect WordPress chunk time')
    }

    // A route is local to this visit. Distinct private URLs can have the
    // same redacted path, so never use the path as a reverse lookup key.
    const {route,shareable}=capture
    const identity={method,path,shareable}
    if (!routes.has(route)) routes.set(route,{identity})
    const seen=routes.get(route)
    assert.deepEqual(seen.identity,identity,'WordPress capture route changed')
    if (!shareable) continue
    assert(method==='GET' && (status===200 || status===304),'Invalid shared WordPress response')
    // A validation can arrive before the full response. Only a 304
    // may omit its type without changing the shared representation.
    if (status===200 || type!==undefined) {
      seen.media??={type}
      assert.deepEqual(seen.media,{type},'Shared WordPress content type changed')
    }
    if (status===200) {
      seen.body??={bytes,sha256}
      assert.deepEqual(seen.body,{bytes,sha256},'Shared WordPress body changed')
    }
  }
}

// Re-evaluate the real server exchanges and native actions on archive review.
// File identity alone cannot establish that a tap fired once or that a session
// was denied after expiry. All wire credentials have already been redacted.
export function verifyWordpressCapture({input,hierarchy,logs,responses,trace},site) {
  assert.equal(input.url,site.url)
  assert.equal(input.contentHash,site.contentHash)
  assert.equal(logs.length,2)
  assert.equal(responses.length,2)
  const origin=new URL(site.url).origin
  assert.equal(new URL(input.core).origin,origin)
  const fixture={key:site.key,url:site.url,coreURL:input.core,origin}
  assert.deepEqual(input.recorded,responses.map(rows=>
    rows.filter(r=>r.type?.startsWith('text/html')).map(r=>r.sha256)))
  verifyFrameLinks(hierarchy,trace)
  assert.equal(hierarchy.length,29)
  for (const [index,events] of logs.entries()) {
    const scripting=index!==0
    const frames=hierarchy.filter(frame=>frame.scripting===scripting)
    verifyEventHistory(frames,events,scripting)
    verifyWordpressPackets(responses[index])
    verifyHTTP({responses:responses[index]},fixture,scripting)
    verifyWalk({frames,events},fixture,scripting)
  }
}

// These navigation and interaction intervals are direct measurements from
// each native host. The end of the interaction is the first verified state,
// so the interval includes observer latency. Performance verdicts use their
// separate physical-device baselines.
function timings(proof,frames,logs) {
  return logs.map((events,i)=>{
    const scripting=i!==0
    const [home,after]=frames.filter(frame=>frame.scripting===scripting)
    const start=events.find(e=>e.type==='navigation' && e.kind===1)
    const present=events.find(e=>e.type==='present' && e.generation===home.page.generation)
    const action=proof.platform==='ios'?'activate':'tap'
    const activation=events.find(e=>e.type===action)
    assert(start && present && activation)
    assert(!events.some(e=>e.type==='error'))
    const since=(end,begin)=>{
      const ns=BigInt(end.timeNs)-BigInt(begin.timeNs)
      assert(ns>=0n)
      return ns.toString()
    }
    assert.equal(home.label,'home')
    assert(home.page.accessibility.length>0)
    if (scripting) {
      assert.equal(after.label,'step-1')
      assert(after.page.revision>home.page.revision)
    }
    return {scripting,firstPresentationNs:since(present,start),verifiedHomeNs:since(home,start),
      firstActivationToObservationNs:since(after,activation),action:after.label}
  })
}

function wordpress(settings,records,siteData) {
  const {sha,stage,out,platform}=settings
  const {S06:browser,S08:site}=records
  const sources=receipts(records,['S06','S08'])
  const reference=proofFile(out,browser.evidence)
  const cases={}
  exact(matrix.wordpressCases,reference.sites)
  assert.equal(reference.provisionedTarget.model,siteData.device)
  assert(siteData.osBuild.includes(reference.provisionedTarget.build ?? reference.provisionedTarget.fingerprint))
  assert.equal(siteData.wordpress.length,24)
  const pins=JSON.parse(readFileSync(join(root,'tests/sites/wordpress/lock.json')))
  for(const [path,hash] of Object.entries(pins))
    assert.equal(digest(readFileSync(join(root,'tests/sites/wordpress',path))),hash)
  const seeds=new Set()
  const prefix=site.directory
  for (const name of matrix.wordpressCases) {
    const captured=reference.sites[name]
    const referenceProof=ref(out,join(browser.directory,captured.path))
    const fixture=proofFile(out,referenceProof)
    assert.equal(fixture.manifest.key,name)
    assert.deepEqual(fixture.manifest.lock,pins)
    assert.equal(fixture.manifest.contentHash,captured.contentHash)
    assert(fixture.accountRecreated && fixture.receiptsReset && fixture.sessionIsolation)
    seeds.add(captured.contentHash)
    exact(['chromium','webkit'],fixture.engines)
    for(const [engine,row] of Object.entries(fixture.engines)) {
      assert.equal(row.version,browsers.engines[engine].version)
      for(const mode of matrix.wordpressModes) {
        assert(row[mode].responses.length>0)
        assert.equal(row[mode].responses.length,captured.browsers[engine][mode+'Responses'])
      }
    }
    const modes={}
    for(const mode of matrix.wordpressModes) {
      const context={stage,sha,platform,check:'wordpress',case:name,mode}
      const observed=siteData.wordpress.filter(row=>row.case===name && row.mode===mode)
      const adapters=[expectedAdapter(platform),'rn-'+platform]
      assert.deepEqual(observed.map(row=>row.adapter).sort(),[...adapters].sort())
      const originals={},measurements={}
      for(const row of observed) {
        const {adapter}=row
        const source=join(out,prefix)
        const original=proofFile(source,row.proof)
        validateProof(source,original,context)
        assert.equal(original.adapter,adapter)
        assert.equal(original.url,row.url)
        assert.equal(original.smoke,false)
        assert.equal(original.device,siteData.device)
        assert.equal(original.osBuild,siteData.osBuild)
        for(const file of [original.enabled,original.updated,original.emitted])
          assert.equal(ref(source,file.path).sha256,file.sha256)
        const versions=proofFile(source,original.versions)
        // Every deployment has a fresh CA. All non-ephemeral pins must
        // agree with the browser run, including PHP, DB and the seed hash.
        const stable=({caSHA256,...pins})=>pins
        assert.deepEqual(stable(versions),stable(fixture.manifest))
        assert.equal(versions.wrongCARejected,true)
        const hierarchy=proofFile(source,original.hierarchy)
        const logs=proofFile(source,original.log)
        verifyWordpressCapture({
          input:proofFile(source,original.input),hierarchy,logs,
          responses:proofFile(source,original.responses),trace:proofFile(source,original.trace)
        },{key:name,url:row.url,contentHash:versions.contentHash})
        measurements[adapter]=timings(original,hierarchy,logs)
        originals[adapter]=ref(out,join(prefix,row.proof.path))
      }
      assert.equal(observed[0].url,observed[1].url)
      // The matrix has one mode cell. Keep both independently validated
      // host captures and the desktop reference. Rebase only artifact paths.
      const sdk=proofFile(out,originals[adapters[0]])
      const rootRef=value=>{
        if(Array.isArray(value)) return value.map(rootRef)
        if(!value || typeof value!=='object') return value
        if (typeof value.path==='string' && typeof value.sha256==='string') {
          const path=join(prefix,value.path)
          assert.equal(digest(artifact(out,path)),value.sha256)
          return {...value,path}
        }
        return Object.fromEntries(Object.entries(value).map(([key,item])=>[key,rootRef(item)]))
      }
      const proof={...rootRef(sdk),originals,reference:referenceProof,measurements,sources}
      validateProof(out,proof,context)
      const evidence=index(settings,'wordpress/'+name+'/'+mode,proof)
      modes[mode]=result(settings,evidence,sources,{originals,reference:referenceProof,measurements})
    }
    const info={...identity(settings),case:name,reference:referenceProof,modes}
    cases[name]=result(settings,index(settings,'wordpress/'+name+'/index',info),sources,{modes})
  }
  assert.equal(seeds.size,1)
  return result(settings,index(settings,'wordpress/index',{...identity(settings),cases}),sources,{cases})
}

export function verifyOrderPainting(bytes,screen) {
  assert.equal(digest(bytes),screen.sha256,'Changed presentation image')
  // Recount every recorded stage, including held EOF and blocked CSS. A
  // plausible numeric threshold cannot establish what the device painted.
  assert.equal(colorCount(bytes,marker,5),screen.pixels,'Marker count differs from archived presentation')
}

function validatedTrace(out,folder,summary,scenario) {
  const details=summary.cases[scenario]
  const receipt=ref(out,join(folder,details.trace))
  const trace=proofFile(out,receipt)
  assert.equal(trace.scenario,scenario)
  validate(trace)
  assert.equal(trace.requests.length,details.requests)
  assert.equal(trace.responses.length,details.responses)
  assert.equal(trace.presentations.length,details.presentations)
  for(const screen of trace.presentations) {
    verifyOrderPainting(artifact(out,join(folder,screen.path)),screen)
  }
  if(scenario==='reverse-early') {
    assert.equal(summary.negatives.length,10)
    assert.deepEqual(negativeChecks(trace),summary.negatives)
  }
  const names=trace.reports.map(report=>report.events.map(e=>e.name).sort())
  return {receipt,trace,names}
}

const criteria={
  chunks:['stream','stream-gzip'],
  insertion:['abort'],
  handshake:['stream','stream-gzip','abort'],
  resources:['fast','modules','data'],
  'responsive-images':['stream'],
  blocking:['reverse-early','reverse-late'],
  'request-reuse':['cache','errors'],
  'parser-visibility':['fast','reverse-early','reverse-late'],
  'script-order':['fast','reverse-early','reverse-late'],
  dynamic:['dynamic'],
  modules:['modules'],
  failures:['errors'],
  lifecycle:['fast','modules','stream'],
  'early-display':['stream','stream-gzip','reverse-early','reverse-late'],
  restoration:['data','abort'],
  differential:scenarios,
  'trace-integrity':['reverse-early','reverse-late']
}

function loadingOrder(settings,records,siteData) {
  const {sha,stage,platform,out}=settings
  const {S07:browser,S08:site}=records
  const sources=receipts(records,['S02','S03','S04','S05','S07','S08'])
  const reference=proofFile(out,browser.evidence)
  const system=platform==='ios'?'WKWebView':'AndroidWebView'
  const engines=['chromium','webkit',system]
  const folder=join(site.directory,'order','domport-'+platform)
  const summary=read(out,join(folder,'summary.json'))
  assert.deepEqual(summary,siteData.order)
  assert.equal(summary.version,sha)
  assert.equal(summary.engine,'domport-'+platform)
  exact(engines,reference.engines)
  exact(scenarios,summary.cases)
  exact(scenarios,reference.comparisons)
  const images=ref(out,join(site.directory,'controls',platform+'-images','images.json'))
  const damaged=proofFile(out,images)
  verifyIndependentCapture('images',damaged,platform)
  const pixels=ref(out,join(site.directory,'controls',platform+'-images','image.png'))
  assert.equal(artifact(out,pixels.path).readUInt32BE(),0x89504e47)
  const input=store(out,'remote/ordering/probes.mjs',readFileSync(join(root,'tests/ordering/probes.mjs')),settings.verifyOnly)
  const adapter=expectedAdapter(platform)
  const source=proofFile(join(out,site.directory),siteData.wordpress.find(row=>row.adapter===adapter).proof)
  const common={sha,runner:source.runner,engine:'domport',
    device:siteData.device,osBuild:siteData.osBuild,adapter}
  const events=[], http={}, controls={}, native={}, ids={}
  function push(type,frame,scenario) {
    const {page}=frame
    const sequence=events.length+1
    events.push({...common,bundleSha256:input.sha256,type,sequence,monotonicNs:frame.timeNs,
      origin:page.address.origin,surfaceId:String(page.surface),generation:String(page.generation),
      requestId:String(page.request),elementId:String(page.nodes['#early'].id),
      data:{scenario,revision:page.revision,views:page.viewCount,
        capture:native[scenario], ...(type==='execution-complete'?{exit:0}:{})}})
    return sequence
  }
  for(const scenario of scenarios) {
    const data=validatedTrace(out,folder,summary,scenario)
    http[scenario]=data.receipt
    const traces=controls[scenario]={}
    for(const engine of engines) {
      const summary=reference.engines[engine]
      assert.equal(summary.engine,engine)
      exact(scenarios,summary.cases)
      const compared=validatedTrace(out,join(browser.directory,engine),summary,scenario)
      assert.equal(compared.receipt.sha256,reference.comparisons[scenario][engine].sha256)
      assert.deepEqual(compared.names,data.names,'Unexpected native event inventory for '+scenario)
      traces[engine]=compared.receipt
    }
    native[scenario]=ref(out,join(folder,scenario+'-native.json'))
    const document=proofFile(out,native[scenario])
    for(const key of ['sha','engine','adapter','device','osBuild']) assert.equal(document[key],common[key])
    assert.equal(document.stage,stage)
    assert.equal(document.url,data.trace.url)
    const final=document.frames.at(-1)
    assert.equal(final.label,'complete')
    const {page}=final
    assert(page.complete && page.viewCount>1 && page.revision>0)
    assert.equal(page.webViews,0)
    assert.equal(page.address.origin,new URL(document.url).origin)
    assert.deepEqual(page.policy,{realm:'Web',installed:false,grants:0,dispatched:0})
    assert(page.nodes['#early'].native.visible)
    const log=document.observations.at(-1).events
    assert(!log.some(e=>e.type==='error'))
    assert(log.some(e=>e.type==='present' && e.generation===page.generation))
    if(!events.length) push('execution-start',final,scenario)
    ids[scenario]=push('native-presentation',final,scenario)
    if(scenario===scenarios.at(-1)) push('execution-complete',final,scenario)
  }
  const context={sha,stage,platform,check:'loadingOrder'}
  const proof={...common,...context,executed:true,host:'runtime',physical:false,
    fallback:false,exit:0,failed:0,skipped:0,flaky:0,timedOut:0,
    command:source.command,sources,input,images,pixels,criteria:{},
    trace:index(settings,'ordering/trace',events),
    http:index(settings,'ordering/http',http),
    reference:index(settings,'ordering/reference',{source:browser.evidence,controls}),
    log:index(settings,'ordering/native',native)}
  for(const row of matrix.criteria.filter(r=>r.check==='loadingOrder')) {
    const names=criteria[row.id.slice('loadingOrder.'.length)]
    assert(names?.length && sources[row.order],'Unverified criterion '+row.id)
    proof.criteria[row.id]=index(settings,'ordering/'+row.id,{
      sha,id:row.id,status:'PASS',observations:names.map(name=>ids[name]),
      assertions:names.length,source:sources[row.order].evidence,
      traces:names.map(name=>({name,runtime:http[name],references:controls[name]}))})
  }
  validateProof(out,proof,context)
  return result(settings,index(settings,'ordering/proof',proof),sources)
}

function candidate(settings) {
  const {sha,platform,stage}=settings
  assert.match(sha,/^[0-9a-f]{40}$/)
  assert(['ios','android'].includes(platform))
  assert(stage==='integration' || fullStages.includes(stage))
  const git=(...args)=>execFileSync('git',args,{cwd:root,encoding:'utf8'}).trim()
  assert.equal(git('rev-parse','HEAD'),sha,'Candidate revision changed')
  assert.equal(git('status','--porcelain','--untracked-files=no'),'','Dirty candidate checkout')
}

function unavailable(settings,sources,reason) {
  const rows=Object.values(sources)
  const status=reason || rows.some(row=>row.status==='FAIL') ? 'FAIL'
    : rows.some(row=>row.status==='BLOCKED') ? 'BLOCKED' : 'NOT RUN'
  return {...identity(settings),sources,status,reason:reason ??
    Object.entries(sources).filter(([,row])=>missing(row)).map(([id,row])=>id+' '+row.status+' '+row.reason).join(', ')}
}

function cell(settings,records,observations,build,ids) {
  const sources=receipts(records,ids)
  let result
  try {
    if (!Object.values(sources).some(missing)) return build(settings,records,observations)
    result=unavailable(settings,sources)
  } catch(error) {
    result=unavailable(settings,sources,'Invalid '+build.name+' evidence ('+detail(error)+')')
  }
  if (build===wordpress) {
    result.cases=Object.fromEntries(matrix.wordpressCases.map(name=>[name,{
      ...identity(settings),status:result.status,reason:result.reason,
      modes:Object.fromEntries(matrix.wordpressModes.map(mode=>[mode,{
        ...identity(settings),status:result.status,reason:result.reason}]))}]))
  }
  return result
}


const firstPage=(frames,label)=>{
  const matches=frames.filter(frame=>frame.label===label)
  assert.equal(matches.length,1)
  return matches[0].page
}

function unchanged(before,after,selector) {
  const node=before.nodes[selector],next=after.nodes[selector]
  assert(node.native.attached && next.native.attached)
  assert.equal(node.id,next.id)
  assert.equal(node.native.handle,next.native.handle)
}

// A recorded count or final URL alone does not establish which native
// control changed the state. Attribute each action to the preceding frame.
function actions(capture,platform,expected) {
  const {frames,events}=capture
  verifyEventHistory(frames,events,false)
  const kind=platform==='ios'?'activate':'tap'
  let focused=false
  const actual=events.flatMap((e,i)=>{
    if (e.type!=='activate' && e.type!=='tap') return []
    assert.equal(e.type,kind)
    const frame=frames.findLast(f=>f.eventCount<=i)
    assert.equal(frame.page.generation,e.generation)
    assert(i<frames.at(-1).eventCount)
    const selector=Object.entries(frame.page.nodes).find(([,node])=>node && node.id===e.id)?.[0]
    // Android hit-tests the text child of an anchor. Its ID is outside
    // the selector inventory. Bind that hit to the matching native link,
    // navigation disposition and destination before the next observation.
    if(!selector && platform==='android' && ['index','details'].includes(frame.label)) {
      const next=frames[frames.indexOf(frame)+1]
      assert(Number.isSafeInteger(e.id) && e.id>0 && frame.page.nodes.a.native.visible)
      assert(frame.page.accessibility.some(item=>item.clickable && item.named && !item.editable))
      assert.deepEqual(next.page.address,frame.page.nodes.a.link)
      assert(events.slice(i+1,next.eventCount).some(event=>event.type==='navigation' &&
        event.generation===e.generation && event.kind===(frame.label==='index'?1:3)))
      return [[frame.label,'a']]
    }
    assert(selector)
    // Focusing a field can be skipped when it already has focus.
    if(selector==='input' || selector==='#root #note') {
      assert(!focused && ['back-index','initial','count-0'].includes(frame.label))
      focused=true
      return []
    }
    return [[frame.label,selector]]
  })
  assert.deepEqual(actual,expected)
}

export function verifyIndependentCapture(name,capture,platform,screen) {
  assert(['ios','android'].includes(platform))
  const {frames,events}=capture
  assert(!events.some(e=>e.type==='error'))
  for(const {page,eventCount,label} of frames) {
    assert.equal(page.webViews,0)
    assert.deepEqual(page.policy,{realm:'Web',installed:false,grants:0,dispatched:0})
    assert(page.revision>0 && page.viewCount>1)
    if(label!=='initial' || !name.endsWith('-client')) {
      assert(events.slice(0,eventCount).some(e=>e.type==='present' && e.generation===page.generation))
    }
  }
  const labels=frames.map(f=>f.label)
  const at=label=>firstPage(frames,label)
  if(name==='scroll') {
    assert.equal(platform,'android')
    assert.deepEqual(labels,['near','far','near-again'])
    const bounds=assertScrollWindow(frames[0],'#top')
    assertScrollWindow(frames[1],'#end',bounds)
    assertScrollWindow(frames[2],'#top',bounds)
    assert.deepEqual(capture.before,capture.after)
    assert(capture.before.batches>0)
    const near=at('near'),far=at('far'),restored=at('near-again')
    assert(far.nodes['#top'].native.y<near.nodes['#top'].native.y)
    for(const id of ['#top','#end']) {
      unchanged(near,far,id)
      unchanged(near,restored,id)
      assert.equal(near.nodes[id].native.visible,id==='#top')
      assert.equal(far.nodes[id].native.visible,id==='#end')
      assert.equal(restored.nodes[id].native.visible,id==='#top')
      for(const axis of ['w','h']) assert.equal(near.nodes[id].native[axis],restored.nodes[id].native[axis])
    }
    verifyEventHistory(frames,events,false)
    return
  }
  if(name==='images') {
    assert.deepEqual(labels,['image-events','sibling'])
    const before=at('image-events'),after=at('sibling')
    assert.equal(capture.state,'checksum=error|good=load|payload=error|checksum:true:0:0|good:true:1:1|payload:true:0:0')
    assert.deepEqual(capture.requests,['/checksum.png','/good.png','/payload.png'])
    assert(before.complete && before.nodes['#continue'].native.visible && before.nodes['#good'].native.visible)
    assert.equal(before.nodes['#continue'].text,'Continue')
    assert.equal(after.nodes['#continue'].text,'Done')
    for(const page of [before,after]) assert.equal(page.nodes['#state'].text,capture.state)
    unchanged(before,after,'#good')
    actions(capture,platform,[['image-events','#continue']])
    return
  }
  if(name==='plain') {
    assert.deepEqual(labels,['index','details','fragment','back-fragment','back-index','saved','early','eof'])
    const index=at('index'),detail=at('details'),early=at('early'),done=at('eof')
    const base=new URL(capture.url)
    const ridge='/paths/ridge.html'
    const address=(path,fragment='')=>({origin:base.origin,path,fragment,query:[]})
    assert.equal(index.nodes.h1.text,'Hill walks')
    assert.deepEqual(index.traces.scripts,[])
    assert.deepEqual(index.nodes.a.link,address(ridge))
    assert.deepEqual(detail.nodes.a.link,address(ridge,'detail'))
    assert.equal(detail.nodes['#detail'].text,'Follow the fence.')
    for(const label of ['details','fragment','back-fragment']) {
      const page=at(label)
      assert.deepEqual(page.address,address(ridge,label==='fragment'?'detail':''))
      assert.equal(page.generation,detail.generation)
    }
    assert.deepEqual(index.address,address('/'))
    assert.deepEqual(at('back-index').address,index.address)
    assert.deepEqual(at('saved').address,address('/saved'))
    assert.equal(at('saved').nodes.h1.text,'Saved')
    assert.deepEqual(capture.requests.filter(r=>r[0]==='POST'),[['POST','/visit']])
    actions(capture,platform,[['index','a'],['details','a'],['back-index','button']])
    assert.deepEqual(capture.timeline.map(e=>e.event),['chunk','visible','eof'])
    const [start,present,end]=capture.timeline.map(e=>BigInt(e.ns))
    assert(start<present && present<=end)
    assert(!early.complete && !early.nodes['#tail'] && done.complete)
    assert.equal(early.generation,done.generation)
    assert(early.nodes['#early'].native.visible)
    assert.equal(early.nodes['#early'].text,'Clear skies • 맑음')
    assert.equal(done.nodes['#tail'].text,'Outlook updated')
    unchanged(early,done,'#early')
    assert(capture.pixels>1000)
    assert.equal(colorCount(screen,[36,113,76],16),capture.pixels)
    return
  }
  assert(/^(react|vue)-(client|hydrate)$/.test(name))
  const hydrate=name.endsWith('-hydrate')
  assert.deepEqual(labels,['initial',...(hydrate?['input','count-0']:['count-0','input']),'count-1','count-2'])
  const pending=at('initial'),first=at('count-0'),input=at('input')
  const field='#root #note'
  assert(!pending.complete)
  assert.equal(input.nodes[field].native.text,'preserved')
  unchanged(first,input,field)
  if(hydrate) {
    unchanged(pending,first,'#action')
    unchanged(pending,first,field)
    assert(!input.complete && input.nodes[field].native.focused && first.nodes[field].native.focused)
  } else {
    assert(!pending.nodes['#action'])
    assert.equal(pending.nodes['#root'].text,'')
  }
  actions(capture,platform,[[hydrate?'count-0':'input','#action'],['count-1','#action']])
  assert.deepEqual(capture.loads.filter(r=>r.method==='POST').map(r=>[r.path,r.body]),[['action','1'],['action','2']])
  assert.deepEqual(capture.loads.filter(r=>r.method==='GET').map(r=>r.path).sort(),
    ['action.mjs','app.mjs','entry.mjs','index.html'])
  for (const i of [0,1,2]) {
    const state=at('count-'+i)
    assert(state.complete)
    assert.equal(state.generation,pending.generation)
    assert.equal(state.nodes['#action'].text,'Count '+i)
    assert.equal(state.nodes['#action'].class,i%2?'narrow':'wide')
    assert.equal(state.nodes['#hint'].text,'Step '+i)
    unchanged(first,state,'#action')
    unchanged(first,state,field)
    if(i || hydrate) assert.equal(state.nodes[field].native.text,'preserved')
    // UIKit reports geometry in points. Android NativeRuntime reports pixels.
    const scale=platform==='ios'?1:state.viewport.scale
    const button=state.nodes['#action'].native,hint=state.nodes['#hint'].native
    assert(Math.abs(button.w/scale-(i%2?176:224))<=1)
    assert(Math.abs((button.x+button.w-hint.x-hint.w)/scale)<=1)
  }
}

function controls(settings,record,routes) {
  const {platform,out}=settings
  const files={}
  const screen=path=>{
    const bytes=artifact(out,path)
    assert.equal(bytes.readUInt32BE(),0x89504e47)
    return {path,sha256:digest(bytes)}
  }
  for (const kind of ['native','rn']) {
    const key=platform+'-'+kind
    const dir=join(record.directory,'controls',key)
    const host=files[key]={}
    const load=(name,image=name)=>{
      const trace=ref(out,join(dir,name+'.json'))
      const capture=proofFile(out,trace)
      host[name]={trace,screen:screen(join(dir,image+'.png'))}
      verifyIndependentCapture(name,capture,platform,name==='plain'?artifact(out,host[name].screen.path):undefined)
      return capture
    }
    const plain=load('plain','first')
    assert.equal(plain.url,routes.plain)
    assert.equal(plain.stream,routes.stream)
    for (const [name,url] of Object.entries(routes.frameworks)) assert.equal(load(name).url,url)
    if(platform==='android') {
      const scroll=load('scroll','scrolled')
      if(kind==='rn') assert(scroll.before.layoutPasses>0)
    }
  }
  return files
}

async function endpoints(settings,record) {
  const data=proofFile(settings.out,record.evidence)
  const {verifyOrigins}=await import('../remote/origins.mjs')
  const routes=verifyOrigins({...identity(settings),paired:true,out:join(settings.out,record.directory)},data)
  assert.deepEqual(data.endpoints,routes,'Unpaired mobile URL receipts')
  return {data,routes}
}

// Run each independent suite at most once. The two OS runs may share a
// directory for S02–S04. All verified inputs are copied into each OS archive,
// which can then be rechecked without contacting a server or starting a device.
export async function remote(options) {
  const settings={...options}
  candidate(settings)
  assert(isAbsolute(settings.out))
  if (!settings.verifyOnly) mkdirSync(settings.out,{recursive:true})
  if (existsSync(settings.out)) {
    for (const key of ['referenceOut','siteOut']) {
      const supplied=settings[key]
      if (supplied && inside(settings.out,supplied))
        settings[key]=join(realpathSync(settings.out),relative(settings.out,supplied))
    }
    settings.out=realpathSync(settings.out)
  }
  const {out}=settings
  const archive=join(out,'remote','index.json')
  let prior
  if (existsSync(archive)) {
    prior=read(out,'remote/index.json')
    assert.deepEqual(identity(prior),identity(settings),'Wrong remote checkpoint')
    settings.verifyOnly=true
    settings.siteOut ??= join(out,prior.records.S08.directory)
    settings.referenceOut ??= join(out,prior.records.S07.directory)
  }
  const records={}
  let siteData,routes
  for(const id of suites) {
    try {
      const row=collectSuite(settings,id)
      records[id]=row
      if (id==='S08' && !missing(row)) {
        const checked=await endpoints(settings,row)
        siteData=checked.data
        routes=checked.routes
        row.controls=controls(settings,row,routes)
      }
    } catch(error) {
      records[id]={...identity(settings),id,platform:shared.includes(id)?'shared':settings.platform,
        status:'FAIL',reason:'Invalid '+id+' evidence ('+detail(error)+')'}
    }
  }
  const checks={
    wordpress:cell(settings,records,siteData,wordpress,['S06','S08']),
    loadingOrder:cell(settings,records,siteData,loadingOrder,['S02','S03','S04','S05','S07','S08'])
  }
  candidate(settings)
  if (!Object.values(checks).some(missing)) {
    const complete={...identity(settings),routes,records,checks}
    index(settings,'index',complete)
  }
  return checks
}

export async function verifyRemotePair(options) {
  const {stage,sha}=options
  const reports={}
  let routes
  for (const platform of ['ios','android']) {
    const out=options[platform]
    assert(isAbsolute(out))
    const settings={stage,sha,platform,out,verifyOnly:true}
    const checks=await remote(settings)
    if (Object.values(checks).some(missing))
      return unavailable(settings,checks)
    const receipt=ref(out,'remote/index.json')
    const index=proofFile(out,receipt)
    const record=index.records.S08
    const {data,routes:actual}=await endpoints(settings,record)
    if (routes) assert.deepEqual(routes,actual,'Different mobile URL on iOS and Android')
    else routes=actual
    reports[platform]={stage,sha,platform,receipt,device:data.device,osBuild:data.osBuild,
      wordpress:checks.wordpress.sha256,loadingOrder:checks.loadingOrder.sha256,
      sources:receipts(index.records,['S06','S07','S08'])}
  }
  return {status:'PASS',stage,sha,routes,reports}
}
