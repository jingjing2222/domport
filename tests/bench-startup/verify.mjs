import assert from 'node:assert/strict'
import { isDeepStrictEqual } from 'node:util'
import { cells, hosts, plan, protocol, ready } from './plan.mjs'
import { runners } from '../harness/evidence.mjs'
import { checkClock } from './ios/index.mjs'

const sum=values=>values.reduce((a,b)=>a+b,0)
const number=v=>Number.isFinite(v)&&v>0
function count(v) {
  assert(Number.isSafeInteger(v)&&v>=0,'Expected a nonnegative count')
  return v
}
function ns(text) {
  assert.equal(typeof text,'string')
  assert.match(text,/^(0|[1-9]\d{0,19})$/)
  return BigInt(text)
}
function diff(end,start){
  assert(end>=start,'Time went backwards')
  const delta=Number(end-start)
  assert(Number.isSafeInteger(delta),'Invalid interval')
  return delta
}
export function nearestRank(values,fraction) {
  assert(values.length && values.every(Number.isFinite))
  assert(fraction>0&&fraction<=1)
  return values.toSorted((a,b)=>a-b)[Math.ceil(fraction*values.length)-1]
}
function describe(values) {
  return {n:values.length,p50:nearestRank(values,.5),p95:nearestRank(values,.95),p99:nearestRank(values,.99)}
}

export function checkTrace(row,assets) {
  const {trial:t,server,clock}=row
  assert.equal(server.index,t.index,'Stale server run')
  assert.deepEqual(server.payload,assets.payloads[t.version-1],'Payload mismatch')
  const {events,requests}=server
  assert(Array.isArray(events)&&events.length<256&&Array.isArray(requests))
  assert(count(server.connections)>=requests.length)
  const freeze=ns(server.freezeNs)
  const sent=new Map()
  requests.forEach((record,i)=>{
    assert.equal(record.order,i)
    assert.equal(record.method,'GET')
    if(record.kind==='web')assert.equal(record.path,'/app/card'+t.version+'.html')
    if(record.kind==='channel'||record.kind==='package')assert.equal(record.path,assets[record.kind+'Path'])
    assert(['200 OK','304 Not Modified'].includes(record.status))
    assert(['web','channel','package'].includes(record.kind))
    const received=ns(record.elapsed)
    assert(received<=freeze,'Request after the trace was collected')
    const delay=t.network==='update-delayed-5000ms'&&record.kind!=='web'?5_000_000_000n:0n
    assert.equal(ns(record.delayNs),delay,'Missing server delay')
    if(record.flushNs===null) {
      assert(delay>0n,'A required response was never delivered')
    }else{
      const flushed=ns(record.flushNs)
      assert(flushed>=received+delay&&flushed<=freeze,'Invalid response flush interval')
    }
    if(record.status==='304 Not Modified'){
      assert(sent.has(record.path)&&sent.get(record.path)<=received,'Conditional response without a delivered representation')
      if(record.kind==='web')assert.equal(t.scenario,'url-warm')
    }else if(record.flushNs!==null)sent.set(record.path,ns(record.flushNs))
    assert.equal(record.sha256,record.kind==='channel'?assets.channel:
      record.kind==='web'?server.payload.html:assets.payloads[1].package)
  })
  events.forEach((e,i)=>{
    if(i)assert(ns(e.at)>=ns(events[i-1].at))
    assert(ns(e.at)<=freeze,'Trace event after snapshot')
    ns(e.value)
    count(e.generation)
  })
  const all=kind=>events.filter(e=>e.kind===kind)
  const versions=kind=>all(kind).map(e=>Number(e.value))
  const resources=requests.map(r=>r.kind)
  const app=!t.scenario.startsWith('url-')
  const mounted=t.host==='domport'
  assert.equal(all('connection').length,server.connections)
  if(t.scenario==='url-warm'&&t.host!=='native'){
    const prime=row.primed
    assert(prime,'Missing priming evidence')
    if(Array.isArray(row.contacts)) {
      assert.equal(prime.complete,true)
      assert.deepEqual(prime.widths,mounted?[260-20*t.version]:[])
      assert.deepEqual(prime.lifecycle.map(e=>e.kind),mounted?['start','commit','complete']:[])
      assert.deepEqual(prime.navigation.map(e=>e.kind),mounted?[]:['commit','complete'])
    } else {
      assert.equal(prime.color,'#0066ff')
      assert(Math.abs(prime.width-(260-20*t.version))<=1/row.environment.scale)
      assert(ns(prime.latestNs)<ns(clock.entry),'Priming inside the measured interval')
    }
  }else assert.equal(row.primed??null,null)
  if(!mounted) {
    assert(events.every(e=>e.kind==='connection'),'Baseline executed Domport')
    assert.deepEqual(row.widths,[])
    assert.deepEqual(row.lifecycle,[])
    assert.deepEqual(row.presentedGenerations,[])
    assert.equal(row.hostPresentation??clock.hostPresentation,undefined)
    if(row.webNavigation)assert.deepEqual(row.webNavigation.map(e=>e.kind),
      t.host==='webview'?['commit','complete']:[])
    assert.equal(server.before,null)
    assert.equal(server.after,null)
    const network=t.host==='webview'&&!ready(t.scenario)
    const limit=t.scenario==='url-warm'?2:1
    assert(network ? resources.length>0&&resources.length<=limit&&resources.every(v=>v==='web') :
      resources.length===0,'Unexpected baseline network')
    return
  }
  const width=260-20*t.version
  assert.deepEqual(row.widths,[width,width-50],'DOM observations differ from visible body')
  const lifecycle=kind=>row.lifecycle.filter(e=>e.kind===kind)
  const commits=lifecycle('commit'),done=lifecycle('complete')
  const acquisition=t.scenario==='first-acquisition',recovery=t.scenario==='recovery'
  const prefix=acquisition?['downloading']:recovery?['start','commit','failed']:[]
  assert.deepEqual(row.lifecycle.map(e=>e.kind),[...prefix,'start','commit','complete'],
    'Navigation lifecycle order')
  const steps=row.lifecycle.slice(acquisition?1:0)
  let prior=0
  while(steps.length) {
    const [start,commit,end]=steps.splice(0,3)
    assert(count(start.request)>0&&start.request===commit.request&&commit.request===end.request)
    assert.equal(start.generation,prior)
    assert(count(commit.generation)>prior&&commit.generation===end.generation)
    prior=commit.generation
  }
  if(acquisition){
    assert.equal(row.lifecycle[0].request,done[0].request)
    assert.equal(row.lifecycle[0].generation,0)
  }
  if(recovery)assert.notEqual(commits[0].request,commits[1].request)
  assert.deepEqual(row.presentedGenerations,[done[0].generation],'Presented a stale or failed generation')
  const presentation=ns(row.hostPresentation??clock.hostPresentation)
  assert(presentation>=ns(commits.at(-1).time)&&presentation<=ns(clock.inputDispatch),'Invalid host presentation')
  if(row.webNavigation)assert.deepEqual(row.webNavigation,[])
  row.lifecycle.forEach((e,i)=>{
    assert(ns(e.time)>=ns(clock.entry)&&ns(e.time)<=ns(clock.settled))
    if(i)assert(ns(e.time)>=ns(row.lifecycle[i-1].time))
    assert(['start','commit','complete','failed','downloading'].includes(e.kind))
  })
  // Warm URL priming uses the same profile but a distinct document.
  const documents=commits.length+(t.scenario==='url-warm'?1:0)
  assert.equal(all('vm').length,documents,'Unexpected bootstrap VM')
  const executions=events.filter(e=>e.kind==='vm'||e.kind==='evaluate')
  assert.deepEqual(executions.map(e=>e.kind),Array.from({length:documents},()=>['vm','evaluate']).flat())
  assert.deepEqual(all('vm').map(e=>e.generation),app?commits.map(e=>e.generation):
    Array(documents).fill(done[0].generation))
  assert.equal(all('evaluate').length,documents,'Unexpected bootstrap script')
  if(!app){
    assert.equal(all('update').length+all('selection').length+all('read').length,0)
    assert.equal(server.before,null)
    assert.equal(server.after,null)
    assert.deepEqual(resources,['web'],'Warm URL must reuse the cold response')
    return
  }
  const expected=t.scenario==='recovery'?[4,2]:[t.version]
  assert.deepEqual(versions('selection'),expected)
  const pins=all('selection')
  assert.deepEqual(pins.map(e=>e.generation),commits.map(e=>e.generation))
  // Every verified asset read belongs to the version currently pinned.
  // The recovery attempt may read its bad entry before the stable fallback.
  let active=0
  const reads=new Set()
  for(const event of events) {
    if(event.kind==='selection') {
      active=Number(event.value)
      assert.equal(event.evidence,assets.payloads[active-1].package)
    }
    if(event.kind==='read') {
      assert.equal(Number(event.value),active,'Mixed release')
      assert.equal(event.evidence,assets.payloads[active-1].html)
      reads.add(active)
    }
  }
  assert.deepEqual([...reads],expected)
  const body=all('body')
  assert.equal(body.length,1,'Expected exactly one real presented body')
  assert.equal(body[0].generation,done[0].generation)
  assert.equal(ns(body[0].value),presentation,'Mismatched body notification')
  assert.deepEqual(events.filter(e=>!['connection','update'].includes(e.kind)).map(e=>e.kind),
    [...expected.flatMap(()=>['selection','read','vm','evaluate']),'body','post-presentation-update'])
  const eligible=all('post-presentation-update')
  assert.equal(eligible.length,1)
  assert.equal(eligible[0].generation,done[0].generation)
  assert(events.indexOf(eligible[0])>events.indexOf(body[0]))
  const initial=events.slice(0,events.indexOf(body[0]))
  if(ready(t.scenario)){
    assert(!initial.some(e=>['update','connection'].includes(e.kind)),'Ready launch waited on OTA')
    assert.equal(all('update').length,1)
    if(t.network==='update-unreachable')assert.deepEqual(resources,[])
    else assert(resources[0]==='channel'&&resources.every(k=>['channel','package'].includes(k)))
  }else{
    assert.deepEqual(resources.slice(0,2),['channel','package'])
    assert.equal(initial.filter(e=>e.kind==='update').length,1)
    assert(initial.findIndex(e=>e.kind==='update')<initial.findIndex(e=>e.kind==='vm'))
  }
  const {before,after}=server
  if(t.scenario==='bundled-first-install'||t.scenario==='first-acquisition')assert.equal(before,null)
  else {
    assert.equal(before.stable.version,2)
    assert.equal(before.staged?.version??null,t.scenario==='recovery'?4:t.scenario==='new-candidate'?3:null)
  }
  const release=t.version===1?after.bundled:after.stable
  assert.equal(release.version,t.version)
  assert.equal(release.digest,server.payload.package)
  if(t.scenario==='recovery')assert(after.quarantine.includes(assets.payloads[3].package))
}

function footprint(snapshot) {
  assert.equal(snapshot.complete,true,'Incomplete child-process attribution')
  const bytes=n=>Number.isSafeInteger(n)&&n>0
  assert(Array.isArray(snapshot.children)&&snapshot.children.every(bytes))
  assert(bytes(snapshot.self))
  return count(snapshot.self+sum(snapshot.children))
}

function visible(frame,expected,color,origin,time,scale,platform) {
  assert.equal(frame.color,color)
  assert(Math.abs(frame.width-expected)<=1/scale && Math.abs(frame.height-48)<=1/scale,'Card bounds mismatch')
  const lower=ns(frame.earliestNs),upper=ns(frame.latestNs)
  const sampled=ns(frame.sampleStartNs)
  assert(origin<=lower && lower<=sampled && sampled<upper && upper===time)
  assert(count(frame.samples)>0)
  if(platform==='ios') {
    assert.deepEqual(frame.edge,[color,'#ffffff'])
    assert.deepEqual(frame.bottom,[color,'#ffffff'])
  }else{
    assert.equal(frame.right,'#ffffff')
    assert.equal(frame.bottom,'#ffffff')
  }
  // An image only brackets presentation. Make the slower end count for
  // Domport and the faster end count for its baseline in an upper bound.
  return {lo:diff(lower>origin?lower:origin,origin),hi:diff(upper,origin)}
}

// Android keeps the Choreographer timestamp separate from callback
// delivery. In particular a frame can be scheduled before host entry.
function checkAndroidFrames(clock,start,settled) {
  const first=ns(clock.firstFrameNs),last=ns(clock.lastFrameNs)
  const arrived=ns(clock.firstCallbackNs)
  assert(first>0n && first<last && last>start && last<=settled && settled<2n**63n,
    'Android frame endpoints outside measurement')
  assert(first<=arrived && start<=arrived && arrived<=settled,
    'Android callback observation outside measurement')
  assert(Array.isArray(clock.periods) && Array.isArray(clock.expectedPeriods))
  assert.equal(clock.callbackCount,clock.periods.length+1,'Incomplete Android callback tape')
  assert.equal(clock.expectedPeriods.length,clock.periods.length,'Missing Android frame targets')
  const elapsed=clock.periods.reduce((sum,p)=>sum+ns(p),0n)
  assert.equal(last-first,elapsed,'Android frame intervals do not join the endpoints')
}

export function timing(row,t,platform) {
  const {clock,display,environment}=row
  const {scale}=environment
  const [start,body,input,dispatch,response,at,apiWait]=
    ['entry','body','input','inputDispatch','response','settled','apiWait'].map(k=>ns(clock[k]))
  assert(start<body && body<=input && input<=dispatch && dispatch<response && response<at,
    'Invalid entry, visibility, input or dispatch clock')
  assert(dispatch-input<2_000_000_000n,'Input on a different timebase')
  assert.equal(apiWait,0n,'Static card cannot have a data API dependency')
  assert.equal(display.quantized,true)
  assert.equal(display.method,platform==='ios'?'XCUIApplication.screenshot':'PixelCopy.window')
  if(platform==='ios')checkClock(row)
  else checkAndroidFrames(clock,start,at)
  const width=260-t.version*20
  const content=visible(display.before,width,'#0066ff',start,body,scale,platform)
  const latency=visible(display.after,width-50,'#ffaa00',input,response,scale,platform)
  assert.equal(count(row.lostInput),0)
  if(t.host==='domport'&&platform==='android') {
    const mount=ns(clock.mount)
    assert(start<=mount&&mount<=ns(clock.hostPresentation),'Missing or stale mount')
  }
  const collected=platform==='android'?ns(clock.settledEnd):at
  assert(collected>=at)
  const onTime=at-body>=5_000_000_000n&&collected-body<=5_500_000_000n
  return {content,latency,apiWait:Number(apiWait),onTime,
    dispatchNs:diff(dispatch,input),settledNs:diff(collected,body)}
}

// A late callback can cover multiple display intervals. Check delivered
// intervals against the device clock at each frame and retain the misses.
// Neither a slow 120 Hz frame nor a requested refresh rate proves 60 Hz.
export function frameStats(clock,jank) {
  assert(Array.isArray(clock.periods)&&clock.periods.length>=5)
  assert.equal(clock.periods.length,clock.expectedPeriods.length)
  const observed=Array.from(clock.periods,ns)
  const expected=Array.from(clock.expectedPeriods,ns)
  const limit=BigInt(Number.MAX_SAFE_INTEGER)
  assert(expected.every(p=>p>0n&&p<=limit))
  assert(observed.every(p=>p<=limit))
  // Choreographer may call back twice for one vsync. Preserve the
  // original indices when pairing later intervals with their targets.
  const positive=observed.filter(p=>p>0n)
  const duplicates=observed.length-positive.length
  assert(positive.length>=5,'Too few distinct frames')
  // Double both sides so the +/- 1.5 ns rounding window stays exact.
  let definite=0,possible=0
  observed.forEach((interval,i)=>{
    if(!interval)return
    const delta=2n*interval-3n*expected[i]
    if(delta>3n) definite++
    if(delta>=-3n) possible++
  })
  const reported=count(jank)
  assert(definite<=reported&&reported<=possible,'Jank counter mismatch')

  // Compare integer nanoseconds without dividing by a rounded period.
  // In floating point, 1.05 - 1 is greater than 0.05.
  function matches(period,hz,frames=1n) {
    const actual=20n*period*BigInt(hz)
    const target=frames*1_000_000_000n
    return actual>=19n*target && actual<=21n*target
  }
  const spans=observed.map((p,i)=>(2n*p+expected[i])/(2n*expected[i])||1n)
  const stratum=protocol.refresh.requestedHz.find(hz=>
    expected.every(p=>matches(p,hz)) &&
    observed.every((p,i)=>!p||matches(p,hz,spans[i])) &&
    positive.filter(p=>matches(p,hz)).length>=5)??'variable'
  const direct=stratum==='variable'?positive:positive.filter(p=>matches(p,stratum))
  return {period:nearestRank(direct.map(Number),.5),
    stratum,jank,frames:positive.length,duplicates}
}

export function checkTrial(row,t,schedule) {
  assert.deepEqual(row.trial,t,'Reordered, missing or substituted trial')
  assert.equal(row.sha,schedule.sha)
  assert.equal(row.status,'PASS',row.reason)
  if(schedule.platform==='android') {
    assert.deepEqual(row.tap,{requested:true,ackIndex:t.index,down:1,up:1,cancel:0},
      'Missing, cancelled or repeated Android tap')
  }
}

export function observation(row,t,schedule,assets) {
  checkTrial(row,t,schedule)
  // Missing memory must not conceal bad OTA ordering, page generations or
  // failed user-visible responses. Validate those independent signals first.
  checkTrace(row,assets)
  const {clock,memory,environment}=row
  const {viewport,scale,textScale,fonts,thermal,power,webview}=environment
  assert(Array.isArray(viewport)&&viewport.length===2&&viewport.every(number)&&viewport[0]>=240)
  assert(number(scale)&&number(textScale)&&Array.isArray(fonts)&&fonts.every(h=>/^[a-f0-9]{64}$/.test(h)))
  assert.deepEqual(fonts,[],'Unexpected font dependency in the color panel')
  const measured=timing(row,t,schedule.platform)
  const frames=frameStats(clock,row.jank)
  assert(Array.isArray(row.unavailable)&&row.unavailable.every(s=>typeof s==='string'&&s.length>0))
  const missing=[...row.unavailable]
  if(!measured.onTime)missing.push('settled measurement outside window')
  if(![thermal,power,webview].every(s=>typeof s==='string'&&s.length&&!/unknown|unavailable/i.test(s)))
    missing.push('environment not observed')
  if(frames.stratum!==t.hz)missing.push('unmatched or variable display rate')
  if(schedule.platform==='android'){
    assert.equal(row.cleanProfile,true,'Cold profile unavailable')
    if(schedule.physical)assert.equal(webview,runners.android.physical.webview)
  }else if(!environment.webKitExecutable)missing.push('system WebKit executable identity')
  assert.equal(memory.metric,schedule.platform==='ios'?'phys_footprint':'pss')
  // A different missing measurement must not mask a contradictory
  // snapshot that claims to include every process.
  const idle=memory.idle.complete===true?footprint(memory.idle):null
  const settled=memory.settled.complete===true?footprint(memory.settled):null
  if(settled!==null && t.host==='webview')
    assert(memory.settled.children.length>0,'A WebView needs child-process memory')
  if(idle===null||settled===null)missing.push('incomplete child-process attribution')
  if(missing.length)throw new MissingMeasurement(missing,frames.stratum)
  return {...measured,...frames,memory:settled-idle,settled,network:row.server.requests.length}
}

class MissingMeasurement extends Error {
  constructor(missing,stratum) {
    super(missing.join(', '))
    this.stratum=stratum
  }
}

// Rank paired differences before rounding. Dividing each latency first
// can move a value on either side of an inclusive half- or full-frame limit.
function extraPeriods(rounds,domEdge,nativeEdge) {
  const ratios=rounds.map(({native,domport})=>{
    const d=BigInt(count(domport.period)), n=BigInt(count(native.period))
    assert(d>0n && n>0n,'Expected positive display periods')
    const x=BigInt(count(domport.latency[domEdge]))
    const y=BigInt(count(native.latency[nativeEdge]))
    return {num:x*n-y*d,den:d*n}
  })
  // Only the sign of this exact cross product enters the sort.
  ratios.sort((a,b)=>Number(a.num*b.den-b.num*a.den))
  const ranked={}, summary={n:ratios.length}
  for(const percentile of [50,95,99]) {
    const q='p'+percentile
    const value=ratios[Math.ceil(percentile*ratios.length/100)-1]
    ranked[q]=value
    summary[q]=Number(value.num)/Number(value.den)
  }
  return {summary,exceeds(q,limit) {
    const {num,den}=ranked[q]
    // The frozen protocol expresses both limits in whole half periods.
    assert(Number.isSafeInteger(2*limit))
    return 2n*num>BigInt(2*limit)*den
  }}
}

export function comparison(rounds) {
  assert(rounds.length>0,'No paired measurements')
  const added=extraPeriods(rounds,'hi','lo')
  const minimum=extraPeriods(rounds,'lo','hi')
  const periods={max:added.summary,min:minimum.summary}
  const summary={}
  for(const host of hosts) {
    const values=rounds.map(round=>round[host])
    const dist=f=>describe(values.map(f))
    summary[host]={
      contentNs:dist(v=>v.content.hi),contentLowerNs:dist(v=>v.content.lo),
      responseNs:dist(v=>v.latency.hi),responseLowerNs:dist(v=>v.latency.lo),
      apiWaitNs:dist(v=>v.apiWait),dispatchNs:dist(v=>v.dispatchNs),framePeriodNs:dist(v=>v.period),
      settleNs:dist(v=>v.settledNs),frames:sum(values.map(v=>v.frames)),
      requests:sum(values.map(v=>v.network)),duplicateCallbacks:sum(values.map(v=>v.duplicates)),
      deltaBytes:dist(v=>v.memory),settledGrowthBytes:values.at(-1).settled-values[0].settled,
      jank:sum(values.map(v=>v.jank))
    }
  }
  const dom=summary.domport,web=summary.webview
  const threshold=protocol.pass
  const reasons=[],unresolved=[]
  for(const key of ['content','response']) {
    const high=dom[key+'Ns'].p95,low=dom[key+'LowerNs'].p95
    const referenceLow=web[key+'LowerNs'].p95,referenceHigh=web[key+'Ns'].p95
    const ratio=threshold.webViewP95RatioStrictlyBelow[key]
    if(low>=ratio*referenceHigh)reasons.push(key+' p95')
    else if(high>=ratio*referenceLow)unresolved.push(key+' p95 overlaps measurement interval')
  }
  for(const q of ['p95','p99']) {
    const max=threshold.nativeAdditionalDisplayPeriodsMax[q]
    if(minimum.exceeds(q,max))reasons.push(q+' additional periods')
    else if(added.exceeds(q,max))unresolved.push(q+' display interval crosses threshold')
  }
  if(dom.deltaBytes.p50>=web.deltaBytes.p50)reasons.push('median memory delta')
  return {status:reasons.length?'FAIL':unresolved.length?'BLOCKED':'PASS',summary,periods,reasons,unresolved}
}

// Reconstruct the plan from the build identity. A submitted manifest cannot
// redefine the sample counts or reclassify measured trials as warmups.
export function verifyCell(rows,expected,schedule,assets) {
  assert(expected.length>0)
  const {cell,hz,cache,network,scenario}=expected[0]
  const reasons=[],rounds=[],variable=[]
  let profile
  if (rows.length!==expected.length)reasons.push('Expected '+expected.length+' records, received '+rows.length)
  for (let i=0;i<expected.length;i++) {
    const t=expected[i],row=rows[i]
    try {
      assert(row,'Missing row')
      const obs=observation(row,t,schedule,assets)
      const environment={...row.environment,method:row.display.method}
      if(!profile)profile=environment
      assert(isDeepStrictEqual(profile,environment),'Matched controls changed')
      if(!t.warmup) {
        const round=rounds[t.round-schedule.warmups]??={}
        assert(!Object.hasOwn(round,t.host))
        round[t.host]=obs
      }
    } catch(error) {
      if(error instanceof MissingMeasurement&&error.stratum!==t.hz)
        variable.push({index:t.index,stratum:error.stratum})
      reasons.push({index:t.index,unavailable:error instanceof MissingMeasurement,reason:String(error.message).slice(0,256)})
    }
  }
  const basis={cell,hz,cache,network,scenario,profile,variable,expected:expected.length,recorded:rows.length}
  if(reasons.length){
    const onlyUnavailable=reasons.every(e=>e.unavailable===true)
    return {...basis,status:onlyUnavailable?'BLOCKED':'FAIL',reasons}
  }
  assert.equal(rounds.length,schedule.samples)
  return {...basis,...comparison(rounds)}
}

export function verifyRun(rows,identity,assets) {
  const schedule=plan(identity)
  assert.equal(assets.payloads.length,4)
  for(const [i,payload] of assets.payloads.entries()){
    assert.equal(payload.version,i+1)
    assert.match(payload.html,/^[a-f0-9]{64}$/)
    assert.match(payload.package,/^[a-f0-9]{64}$/)
  }
  assert.match(assets.channel,/^[a-f0-9]{64}$/)
  assert([assets.channelPath,assets.packagePath].every(p=>typeof p==='string'&&p.startsWith('/')))
  assert(assets.packagePath.includes(assets.payloads[1].package),'Package path mismatch')
  const results=cells(schedule).map(expected=>
    verifyCell(rows.slice(expected[0].index,expected.at(-1).index+1),expected,schedule,assets))
  const exact=rows.length===schedule.trials.length
  const status=!exact||results.some(r=>r.status==='FAIL')?'FAIL':
    !schedule.physical||results.some(r=>r.status!=='PASS')?'BLOCKED':'PASS'
  return {sha:schedule.sha,platform:schedule.platform,stage:schedule.stage,physical:schedule.physical,
    status,expected:schedule.trials.length,recorded:rows.length,results}
}
