import assert from 'node:assert/strict'
import { test } from 'node:test'
import { spawnSync } from 'node:child_process'
import { mkdtempSync,readFileSync,rmSync,statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { checkFunctional } from './archive.mjs'
import { cells, plan, hosts } from './plan.mjs'
import { checkTrace, comparison, frameStats, nearestRank, observation, timing, verifyCell } from './verify.mjs'
import { focused, launcherFocused, pss, webChildren, readMemory, tapCommand, recordDispatch, reply } from './android/control.mjs'

const sha='0'.repeat(40)
const hardware={sha,platform:'android',physical:true,stage:'w13'}
test('each physical cell has five warmups and a balanced interleaving of 100 measured trials per host',()=>{
  for(const platform of ['android','ios']) {
    const schedule=plan({...hardware,platform})
    assert.equal(schedule.trials.length,6930)
    const groups=cells(schedule)
    assert.equal(groups.length,22)
    for(const group of groups){
      assert.equal(group.length,315)
      for(const host of hosts){
        assert.equal(group.filter(t=>t.host===host&&t.warmup).length,5)
        assert.equal(group.filter(t=>t.host===host&&!t.warmup).length,100)
      }
      for(let i=0;i<group.length;i+=3){
        assert.deepEqual(group.slice(i,i+3).map(t=>t.host).sort(),hosts.toSorted())
        if(i)assert.notEqual(group[i].host,group[i-3].host)
      }
    }
    assert.equal(verifyCell([],groups[0],schedule,{}).status,'FAIL')
    const rehearsal=plan({...hardware,platform,physical:false,stage:'integration'})
    assert.equal(rehearsal.trials.length,33)
    assert(rehearsal.trials.every(t=>!t.warmup))
  }
})

test('frame duration requires direct evidence and retains jank and duplicate callbacks',()=>{
  const f=(measure,target,missed)=>frameStats({
    periods:measure.map(String),expectedPeriods:measure.map(()=>String(target))},missed)
  const direct=Array(6).fill(8333333)
  assert.equal(f(Array(6).fill(16666667),8333333,6).stratum,'variable')
  assert.equal(f(Array(6).fill(33333333),16666667,6).stratum,'variable')
  const result=f([...direct,16666667,0,8333334,25000000],8333333,2)
  assert.deepEqual(result,{period:8333333,stratum:120,jank:2,frames:9,duplicates:1})
  assert.equal(f([8333333,...Array(6).fill(16666667)],16666667,0).stratum,'variable')
  assert.throws(()=>f([0,0,0,0,0,0],8333333,0))
  assert.throws(()=>f([...direct,16666667],8333333,0))
  assert.throws(()=>frameStats({periods:direct.map(String),expectedPeriods:[]},0))
})

test('the five percent refresh band includes its endpoints for direct and missed frames',()=>{
  for(const [hz,p,upper,lowerTriple] of [
    [60,16666667,17500000,47500000],
    [120,8333333,8750000,23750000]
  ]) {
    const direct=Array(5).fill(p)
    const measure=(values,missed=0,target=p)=>frameStats({
      periods:values.map(String),expectedPeriods:values.map(()=>String(target))
    },missed)
    const edge=measure([p,p,upper,upper,upper])
    assert.equal(edge.stratum,hz)
    assert.equal(edge.period,upper)
    assert.equal(measure(direct,0,upper).stratum,hz)
    assert.equal(measure(direct,0,upper+1).stratum,'variable')
    assert.equal(measure([...direct,upper+1]).stratum,'variable')
    assert.equal(measure([...direct,upper*2],1).stratum,hz)
    assert.equal(measure([...direct,upper*2+1],1).stratum,'variable')
    assert.equal(measure([...direct,lowerTriple],1).stratum,hz)
    assert.equal(measure([...direct,lowerTriple-1],1).stratum,'variable')
    // Normalized periods alone cannot supply the five direct samples.
    assert.equal(measure([p,p,p,p,upper*2],1).stratum,'variable')
    assert.equal(measure([...direct,...Array(7).fill(upper*2)],7).period,p)
    // At 9.5 periods a tie rounds up to ten. One ns earlier rounds to
    // nine, which leaves the normalized period outside the allowed band.
    const tie=19*(p+1)/2
    assert.equal(measure([...direct,tie],1,p+1).stratum,hz)
    assert.equal(measure([...direct,tie-1],1,p+1).stratum,'variable')
  }
})

test('safe integer clock values retain both half-nanosecond jank boundaries',()=>{
  const check=(expected,period,jank)=>frameStats({
    periods:[...Array(5).fill('16666667'),String(period)],
    expectedPeriods:[...Array(5).fill('16666667'),String(expected)]
  },jank)
  // Each input is safe as a Number, but the unrounded 1.5x threshold
  // lies between adjacent representable integers.
  assert.equal(check(4000000000000001,6000000000000000,1).stratum,'variable')
  assert.equal(check(4000000000000003,6000000000000006,0).stratum,'variable')
  assert.throws(()=>check(4000000000000001,5999999999999999,1),/Jank counter/)
  assert.throws(()=>check(4000000000000003,6000000000000007,0),/Jank counter/)
  assert.throws(()=>check(16666667,'9007199254740993',1))
})

test('a rounding tie cannot erase a definite miss or create another missed frame',()=>{
  const inspect=(hz,extra,jank)=>{
    const ticks=Math.round(1e9/hz)
    const periods=[...Array(5).fill(ticks),...extra].map(String)
    return frameStats({periods,expectedPeriods:periods.map(()=>String(ticks))},jank)
  }
  for(const hz of [60,120]) {
    const half=1.5*Math.round(1e9/hz)
    const low=Math.floor(half),high=Math.ceil(half)
    for(const near of [low-1,low,high,high+1]) {
      assert.equal(inspect(hz,[near],0).jank,0)
      assert.equal(inspect(hz,[near],1).jank,1)
    }
    assert.throws(()=>inspect(hz,[low-2],1),/Jank counter/)
    assert.throws(()=>inspect(hz,[high+2],0),/Jank counter/)
    assert.throws(()=>inspect(hz,[high],2),/Jank counter/)
    assert.throws(()=>inspect(hz,[low,high+4],0),/Jank counter/)
    assert.throws(()=>inspect(hz,Array(6).fill(high),12),/Jank counter/)
    assert.equal(inspect(hz,[0,low,high+4],1).duplicates,1)
    assert.throws(()=>inspect(hz,[0,low,high+4],3),/Jank counter/)
  }
  const mixed={periods:['16666667',...Array(5).fill('8333333'),'16666667'],
    expectedPeriods:['16666667',...Array(6).fill('8333333')]}
  assert.equal(frameStats(mixed,1).stratum,'variable')
  assert.throws(()=>frameStats(mixed,0),/Jank counter/)
  const clock={periods:Array(5).fill('8333333'),expectedPeriods:Array(5).fill('8333333')}
  assert.throws(()=>frameStats({...clock,expectedPeriods:[...clock.expectedPeriods.slice(1),'9007199254740993']},0))
})

test('a duplicated callback does not shift the expected period of a later jank sample',()=>{
  const clock={periods:['0',...Array(5).fill('16666667')],
    expectedPeriods:['8333333',...Array(5).fill('16666667')]}
  assert.throws(()=>frameStats(clock,1),/Jank counter mismatch/)
  assert.deepEqual(frameStats(clock,0),{period:16666667,stratum:'variable',jank:0,frames:5,duplicates:1})
})

function matchedRound(domPeriod,nativePeriod,domLatency,nativeLatency) {
  const measure=(period,ns,memory)=>({content:{lo:ns,hi:ns},latency:{lo:ns,hi:ns},
    period,memory,apiWait:0,settled:10000,jank:0,dispatchNs:2,settledNs:5000000000,
    frames:300,network:0,duplicates:0})
  return {domport:measure(domPeriod,domLatency,1),native:measure(nativePeriod,nativeLatency,1),
    webview:measure(domPeriod,1000000000,2)}
}
const ranks=(high,count=100)=>Array.from({length:100},(_,i)=>i<count?
  structuredClone(high):matchedRound(16666667,16666667,20000000,20000000))

test('the native p95 limit includes an exact half period',()=>{
  const rows=ranks(matchedRound(16666666,16666666,16666672,8333339))
  const verdict=comparison(rows)
  assert.equal(verdict.status,'PASS')
  assert.equal(verdict.periods.max.p95,0.5)
  for(const r of rows)r.domport.latency.hi++
  assert.equal(comparison(rows).status,'BLOCKED')
  for(const r of rows)r.domport.latency.lo++
  assert.deepEqual(comparison(rows).reasons,['p95 additional periods'])
})

test('the native p99 limit includes an exact whole period on the second slowest round',()=>{
  const rows=ranks(matchedRound(8333333,8333333,16666672,8333339),2)
  const verdict=comparison(rows)
  assert.equal(verdict.status,'PASS')
  assert.equal(verdict.periods.max.p99,1)
  assert.equal(verdict.periods.max.p95,0)
  for(const r of rows.slice(0,2))r.domport.latency.hi++
  assert.deepEqual(comparison(rows).unresolved,['p99 display interval crosses threshold'])
  for(const r of rows.slice(0,2))r.domport.latency.lo++
  assert.deepEqual(comparison(rows).reasons,['p99 additional periods'])
  rows.reverse()
  assert.equal(comparison(rows).status,'FAIL')
  rows[99]=rows[0]
  assert.equal(comparison(rows).status,'PASS')
})

test('a one-unit cross-product excess cannot round down to the allowed latency',()=>{
  // Both ratios in each pair use measured periods within one 60 Hz stratum.
  // Dividing the inputs first yields exactly 0.5 or 1 in binary64.
  for(const [d,n,x,y,k,count,q] of [
    [16666655,16666679,267013702,258680747,1,6,'p95'],
    [16666641,16666642,533332513,516665903,2,2,'p99'],
    // Adding whole periods preserves the difference but moves the cross
    // products outside the safe integer range for binary64.
    [16666655,16666679,567013492,558680969,1,6,'p95'],
    [16666641,16666642,566665795,549999187,2,2,'p99']
  ]) {
    const product=BigInt(d)*BigInt(n)
    const diff=BigInt(x)*BigInt(n)-BigInt(y)*BigInt(d)
    assert.equal(diff,BigInt(k)*product/2n+1n)
    const rows=ranks(matchedRound(d,n,x,y),count)
    const fail=comparison(rows)
    assert.deepEqual(fail.reasons,[q+' additional periods'])
    assert(fail.periods.min[q]>k/2)
    for(const r of rows.slice(0,count))r.domport.latency.lo--
    assert.equal(comparison(rows).status,'BLOCKED')
    for(const r of rows.slice(0,count))r.domport.latency.hi--
    assert.equal(comparison(rows).status,'PASS')
  }
})

test('matched response percentiles retain round identity and both measured periods',()=>{
  const p=16666667
  const rows=ranks(matchedRound(p,p,3*p,p),50)
  for(let i=50;i<100;i++)rows[i]=matchedRound(p,p,p,3*p)
  assert.deepEqual(comparison(rows).periods.max,{n:100,p50:-2,p95:2,p99:2})
  const cross=ranks(matchedRound(16666000,16667000,3*16666000,3*16667000))
  assert.equal(comparison(cross).periods.max.p99,0)
  const sample=cross[0]
  sample.domport.latency.lo=0
  sample.native.latency.lo=0
  const bounds=comparison(Array(100).fill(sample)).periods
  assert.equal(bounds.max.p95,3)
  assert.equal(bounds.min.p95,-3)
})

test('rank comparisons normalize every denominator before ordering the tail',()=>{
  const a=16666668,b=16666664
  const rows=ranks(matchedRound(b,b,b*1.5+1,b),5)
  rows[5]=matchedRound(a,a,a*1.5,a)
  const result=comparison(rows)
  assert.equal(result.status,'PASS')
  assert.equal(result.periods.max.p95,0.5)
  assert(result.periods.min.p99>0.5)
  const ordered=Array.from({length:100},(_,i)=>{
    const k=37*i%100,p=16666660+i%16
    return matchedRound(p,p,(k+1)*p,(100-k)*p)
  })
  for(const set of [ordered,ordered.toReversed()]) {
    assert.deepEqual(comparison(set).periods.min,{n:100,p50:-1,p95:89,p99:97})
  }
})

test('the paired clock accepts zero latency but rejects invalid durations and periods',()=>{
  const sample=matchedRound(16666667,16666667,0,0)
  assert.equal(comparison(ranks(sample)).periods.max.p99,0)
  for(const peer of ['native','domport']) {
    const bad=structuredClone(sample)
    bad[peer].period=0
    assert.throws(()=>comparison(ranks(bad)),/positive display periods/)
    for(const value of [-1,0.5,2**53,'1']) {
      const row=structuredClone(sample)
      row[peer].latency.lo=value
      assert.throws(()=>comparison(ranks(row)),/nonnegative count/)
    }
  }
  assert.throws(()=>comparison([]),/No paired measurements/)
})

test('nearest-rank bounds never resolve an ambiguous p95 as a pass',()=>{
  const sample=Array.from({length:100},(_,i)=>100-i)
  assert.equal(nearestRank(sample,.95),95)
  assert.equal(nearestRank(sample,.99),99)
  assert.throws(()=>nearestRank([],1))
  assert.throws(()=>nearestRank([Infinity],1))
  const fixture=(lo,hi,memory)=>({content:{lo,hi},latency:{lo,hi},period:100,memory,apiWait:0,
    settled:10000,jank:0,dispatchNs:2,settledNs:5000000000,frames:300,network:0,duplicates:0})
  const rows=Array.from({length:100},()=>({domport:fixture(9,12,2),native:fixture(1,5,1),
    webview:fixture(20,23,4)}))
  assert.equal(comparison(rows).status,'PASS')
  for(const r of rows)r.webview=fixture(10,15,4)
  assert.equal(comparison(rows).status,'BLOCKED')
  for(const r of rows)r.domport=fixture(120,130,8)
  const failed=comparison(rows)
  assert.equal(failed.status,'FAIL')
  assert(failed.reasons.includes('median memory delta')&&failed.reasons.includes('p99 additional periods'))
})

test('PSS totals must be unique, complete KiB counts on the same line',()=>{
  assert.equal(pss('  TOTAL  8317  91\n  TOTAL PSS: 8,317  TOTAL RSS: 19000'),8317*1024)
  assert.equal(pss('TOTAL PSS: 12,340,000\r\n'),12340000*1024)
  assert.equal(pss('  TOTAL   19032  191\n'),19032*1024)
  for(const invalid of [
    'TOTAL PSS: 1,','TOTAL PSS: 15,00','TOTAL PSS: 2,,234','TOTAL PSS: 9123KiB',
    'TOTAL PSS: 19.5','TOTAL PSS:\n 45','TOTAL PSS: 12\nTOTAL PSS: 12',
    'TOTAL   77  66\nTOTAL PSS: unavailable','TOTAL PSS: 0',
    'TOTAL PSS: 12 TOTAL PSS: 12','TOTAL  248  91\nTOTAL PSS: 8317','TOTAL PSS: 8796093022208','TOTAL  123  0\nTOTAL  456  1'
  ])assert.equal(pss(invalid),null,invalid)
})

test('the WebView PSS collector requires a renderer bound to the exact host',()=>{
  const app='dev.domport.startup.r0123456789abcdef'
  const block=(client,id)=>'  * ServiceRecord{a u0 '+app+'/org.chromium.content.app.SandboxedProcessService0:0}\n'+
    '    app=ProcessRecord{abc '+id+':com.google.android.webview:sandboxed_process0/u0a390i42}\n'+
    '    * Client AppBindRecord{abc ProcessRecord{abc '+client+'/u0a390}}\n'
  const header='ACTIVITY MANAGER SERVICES (dumpsys activity services)\n'
  assert.equal(pss('TOTAL PSS: 38,107 TOTAL RSS: 83129'),38107*1024)
  assert.equal(pss('  TOTAL   19032  191'),19032*1024)
  assert.equal(pss('No process found'),null)
  const own=block('431:'+app,452)
  const other=block('4311:'+app,457)+block('431:'+app+'a',444)+
    block('431:'+app+'.other',445)+block('431:'+app+':foreign',446)
  assert.deepEqual(webChildren(header+own+other+own,app,431),[452])
  assert.deepEqual(webChildren(header+other,app,431),[])
  assert.equal(webChildren(header+own.replace('452:','?:'),app,431),null)
  assert.equal(webChildren(own,app,431),null)
  assert.throws(()=>webChildren(header,'arbitrary',431))
})

test('the PSS channel checks only the admitted process and rejects PID reuse on either side',async()=>{
  const app='dev.domport.startup.r0123456789abcdef'
  let script
  await readMemory(value=>{
    script=value
    return 'TOTAL PSS: 15\n__DOMPORT_MEMORY_BOUNDARY__\nACTIVITY MANAGER SERVICES\n'
  },app,431,'native','settled',false)
  assert(!script.includes('pidof '),'A full process scan in each sample can exceed the PSS window')
  assert.equal(script.split('/proc/431/cmdline').length,3)
  const dir=mkdtempSync(join(tmpdir(),'domport-memory-'))
  try {
    // Run the generated checks with a local NUL-terminated process name.
    const measure=(initial,final)=>{
      const program=[
        'printf "%s\\0ignored\\0" "$1" > name',
        'dumpsys() { if [ "$1" = activity ]; then printf "%s\\0" "$NEXT" > name; fi; }',
        script.replaceAll('/proc/431/cmdline','name')
      ].join('\n')
      return spawnSync('bash',['-c',program,'reader',initial],
        {cwd:dir,env:{PATH:process.env.PATH,NEXT:final},encoding:'utf8'})
    }
    assert.equal(measure(app,app).status,0)
    const stale=measure(app+'.other',app)
    assert.equal(stale.status,11)
    assert.equal(stale.stdout,'')
    assert.equal(measure(app,app+':renderer').status,11)
    assert.equal(measure('',app).status,11)
  } finally {rmSync(dir,{recursive:true,force:true})}
})

test('WebView PSS rejects a renderer replaced during the parent sample',async()=>{
  const app='dev.domport.startup.r0123456789abcdef'
  let child=452
  const shell=script=>{
    const result=[]
    for(const line of script.split('\n')){
      if(line.startsWith('dumpsys meminfo --local ')){
        const pid=Number(line.split(' ')[3])
        if(pid===431)child=455
        result.push('TOTAL PSS: '+pid)
      } else if(line.startsWith('echo '))result.push(line.slice(5))
      else if(line.startsWith('dumpsys activity services ')){
        result.push('ACTIVITY MANAGER SERVICES',
          '  * ServiceRecord{a u0 '+app+'/org.chromium.content.app.SandboxedProcessService0:0}',
          '    app=ProcessRecord{abc '+child+':com.google.android.webview:sandboxed_process0/u0a390i42}',
          '    * Client AppBindRecord{abc ProcessRecord{abc 431:'+app+'/u0a390}}')
      }
    }
    return result.join('\n')+'\n'
  }
  const swapped=await readMemory(shell,app,431,'webview','settled',false)
  assert.equal(swapped.complete,false,'parent and renderer must share a stable binding')
  const stable=await readMemory(shell,app,431,'webview','settled',false)
  assert.deepEqual(stable,{self:431*1024,children:[455*1024],complete:true})
})

test('PSS snapshots bind both ends of every batch and reject changed renderers',async()=>{
  const app='dev.domport.startup.r0123456789abcdef'
  const services='ACTIVITY MANAGER SERVICES (dumpsys activity services)\n'
  const renderer=pid=>'  * ServiceRecord{a u0 '+app+'/org.chromium.content.app.SandboxedProcessService0:0}\n'+
    '    app=ProcessRecord{abc '+pid+':com.google.android.webview:sandboxed_process0/u0a390i42}\n'+
    '    * Client AppBindRecord{abc ProcessRecord{abc 431:'+app+'/u0a390}}\n'
  const samples=(...reports)=>script=>{
    const commands=script.split('\n')
    assert.equal(commands[0],commands.at(-1))
    assert(commands[0].includes('/proc/431/cmdline'))
    assert(commands[0].includes('= "'+app+'"'))
    const [ids,children]=reports.shift()
    assert.deepEqual(commands.filter(c=>c.startsWith('dumpsys meminfo ')),
      ids.map(id=>'dumpsys meminfo --local '+id+' || exit 12'))
    assert.equal(commands.at(-2),'dumpsys activity services '+app+' || exit 13')
    const separator=commands.find(c=>c.startsWith('echo '))?.slice(5)
    const bindings=children===null?'unavailable':services+children.map(renderer).join('')
    return ids.map(id=>'TOTAL PSS: '+id+'\n'+separator+'\n').join('')+bindings
  }
  const read=(shell,host='webview',key='settled',primed=false)=>readMemory(shell,app,431,host,key,primed)
  const single=[[431],[]], empty=[[],[]]
  const group=[[],[454,452,452]], stable=[[431,452,454],[452,454]]
  const complete={self:431*1024,children:[452*1024,454*1024],complete:true}
  for(const host of ['native','domport'])for(const ids of [[],[452],null]){
    const sample=samples([[431],ids])
    let calls=0
    const data=await read(cmd=>{calls++;return sample(cmd)},host)
    assert.equal(calls,1)
    assert.deepEqual(data,{self:431*1024,children:[],complete:ids?.length===0})
  }
  assert.deepEqual(await read(samples(group,stable)),complete)
  for(const changed of [[452,455],[452],[452,454,456],[],null]){
    const data=await read(samples(group,[[431,452,454],changed]))
    assert.equal(data.complete,false,'renderer set changed')
    assert.deepEqual(data.children,[],'discard readings with uncertain ownership')
  }
  assert(!(await read(samples(empty,single))).complete)
  assert(!(await read(samples(empty,single),'webview','settled',true)).complete)
  assert(!(await read(samples(group,stable),'webview','idle')).complete)
  assert((await read(samples(group,stable),'webview','idle',true)).complete)
  assert((await read(samples(empty,single),'webview','idle')).complete)
  assert((await read(samples(empty,single),'webview','idle',true)).complete)
  const missing=samples(group,stable)
  assert.deepEqual(await read(cmd=>missing(cmd).replace('TOTAL PSS: 452','unavailable')),
    {self:431*1024,children:[454*1024],complete:false})
  const unreadable=[[],null], unreadableAfter=[[431],null]
  for(const replies of [[unreadable,single],[empty,unreadableAfter]]){
    const invalid=await read(samples(...replies),'webview','idle',true)
    assert.equal(invalid.complete,false,'an unavailable binding list is not an empty list')
  }
  const sole=samples([[],[452]],[[431,452],[452]])
  assert.deepEqual(await read(cmd=>sole(cmd).replace('TOTAL PSS: 452','unavailable')),
    {self:431*1024,children:[],complete:false})
  const parentMissing=samples(group,stable)
  assert.deepEqual(await read(cmd=>parentMissing(cmd).replace('TOTAL PSS: 431','unavailable')),
    {...complete,self:null,complete:false})
  const truncated=samples(group,stable)
  await assert.rejects(()=>read(cmd=>truncated(cmd).replace('__DOMPORT_MEMORY_BOUNDARY__','')),
    /Incomplete Android PSS snapshot/)
  await assert.rejects(()=>read(()=>services))
  await assert.rejects(()=>readMemory(()=>assert.fail(),app+'; echo',431,'native','idle',false),/match/)
  await assert.rejects(()=>readMemory(()=>assert.fail(),app,'431; echo','native','idle',false),/SafeInteger/)
})

test('only the exact benchmark activity on display zero may receive an input',()=>{
  const app='dev.domport.startup.r0123456789abcdef'
  const display=(id,target)=>'  Display: mDisplayId='+id+' (organized)\n  mCurrentFocus=Window{1a2 u0 '+target+'}\n'
  const activity=app+'/dev.domport.bench.MainActivity'
  const other=display(3,activity)
  assert(focused(display(0,activity),app))
  assert(focused(other+display(0,activity),app))
  for(const invalid of [other,display(0,activity+'Other'),display(0,'another.'+activity),
    display(0,'system/not-owned')+other, display(0,activity)+display(0,activity),
    display(0,activity)+'  mCurrentFocus=null\n'])assert(!focused(invalid,app))
})

test('physical trials cannot displace another foreground task between launches',()=>{
  const home='priority=0\nexample.home/.Launcher'
  const display=(id,target)=>'  Display: mDisplayId='+id+' (organized)\n  mCurrentFocus=Window{1a2 u0 '+target+'}\n'
  const ready=display(0,'example.home/example.home.Launcher')
  assert(launcherFocused(ready, home))
  assert(launcherFocused(display(1,'other.app/.View') + ready, home))
  for (const list of [display(1,'example.home/.Launcher'), ready+ready,
    display(0,'example.home.suffix/.Launcher'), display(0,'other.app/example.home.Launcher'),
    'Display: mDisplayId=0 (organized)\n mCurrentFocus=null\n',ready+'  mCurrentFocus=null\n']) {
    assert(!launcherFocused(list,home))
  }
  assert(!launcherFocused(ready,'No activity found'))
  assert(!launcherFocused(ready,'android/com.android.internal.app.ResolverActivity'))
})

test('a fresh URL or acquisition requires a real body before any conditional reply',()=>{
  const payload={html:'a'.repeat(64)},assets={payloads:[{},payload,payload]}
  const make=(scenario,responses)=>{
    const version=scenario==='first-acquisition'?2:3
    const requests=responses.map((status,order)=>({order,method:'GET',kind:'web',sha256:payload.html,status,
      elapsed:String(100+order*100),delayNs:'0',flushNs:String(130+order*100),path:'/app/card'+version+'.html'}))
    return {trial:{index:1,host:'webview',scenario,network:'loopback',version},server:{
      index:1,payload,requests,events:requests.map((r,i)=>({kind:'connection',at:String(i),generation:0,value:String(i+1)})),
      connections:requests.length,before:null,after:null,freezeNs:'400'},
      clock:{entry:'200'},environment:{scale:2},widths:[],lifecycle:[],presentedGenerations:[],
      primed:scenario==='url-warm'?{latestNs:'150',width:200,color:'#0066ff'}:null}
  }
  const ok='200 OK',conditional='304 Not Modified'
  for(const scenario of ['url-cold','url-warm','first-acquisition']) {
    checkTrace(make(scenario,[ok]),assets)
    assert.throws(()=>checkTrace(make(scenario,[conditional]),assets))
    for(const bad of [null,'9','411']) {
      const row=make(scenario,[ok])
      row.server.requests[0].flushNs=bad
      assert.throws(()=>checkTrace(row,assets))
    }
  }
  checkTrace(make('url-warm',[ok,conditional]),assets)
  assert.throws(()=>checkTrace(make('url-warm',[conditional,ok]),assets))
})

function androidRow() {
  const schedule=plan({...hardware,physical:false})
  const trial=schedule.trials.find(t=>t.host==='webview' && t.scenario==='bundled-first-install')
  const payload={version:1,html:'a'.repeat(64)}
  const assets={payloads:[payload]}
  const panel=(color,width,earliestNs,latestNs)=>({color,width,height:48,right:'#ffffff',bottom:'#ffffff',
    samples:1,earliestNs,sampleStartNs:earliestNs,latestNs})
  const entry='1000',body='3000',input='4500',response='6000'
  const row={sha,status:'PASS',trial,unavailable:[],lostInput:0,cleanProfile:true,jank:0,
    tap:{requested:true,ackIndex:trial.index,down:1,up:1,cancel:0},
    server:{index:trial.index,payload,requests:[],events:[],connections:0,before:null,after:null,freezeNs:'400'},
    widths:[],lifecycle:[],presentedGenerations:[],primed:null,
    environment:{viewport:[360,780],scale:2,textScale:1,fonts:[],thermal:'nominal',power:'ac',webview:'local'},
    clock:{entry,body,input,inputDispatch:'4600',response,apiWait:'0',settled:'5000003000',settledEnd:'5000013000',
      firstFrameNs:'800',firstCallbackNs:'1250',lastFrameNs:'91667468',callbackCount:7,
      periods:['8333333',...Array(5).fill('16666667')],expectedPeriods:Array(6).fill('16666667')},
    display:{quantized:true,method:'PixelCopy.window',before:panel('#0066ff',240,entry,body),
      after:panel('#ffaa00',190,input,response)},
    memory:{metric:'pss',idle:{self:100,children:[],complete:true},
      settled:{self:200,children:[50,50],complete:true}}}
  return {row,trial,schedule,assets}
}

test('a successful Android startup proves one acknowledged tap and one complete touch',()=>{
  const {row,trial,schedule,assets}=androidRow()
  const verify=value=>verifyCell([value],[trial],schedule,assets).status
  const baseline=structuredClone(row)
  baseline.clock.periods[0]='16666667'
  baseline.clock.lastFrameNs='100000802'
  assert.equal(observation(baseline,trial,schedule,assets).memory,200)
  assert.equal(verify(row),'BLOCKED')
  // Even a blocked refresh-rate comparison must first reject missing,
  // stale, cancelled, duplicated and unrelated input observations.
  for(const tap of [undefined,null,...[
    {requested:false},{requested:1},{ackIndex:null},{ackIndex:String(trial.index)},
    {ackIndex:trial.index+1},{down:0},{down:2},{down:true},{up:0},{up:2},
    {cancel:1},{cancel:null},{x:32}
  ].map(changes=>({...row.tap,...changes}))]){
    assert.equal(verify({...row,tap}),'FAIL')
  }
})

test('a virtual Android rehearsal cannot pass with a missing or substituted tap',()=>{
  const {row,trial,schedule,assets}=androidRow()
  row.server.origin='https://127.0.0.1:43443'
  const run=value=>checkFunctional([value],{...schedule,stage:'integration',
    trials:[trial]},assets)
  // Virtual hardware may lack a matched refresh rate, but the functional
  // result still depends on the same touch receipt as the physical run.
  assert.equal(run(row).status,'PASS')
  for(const tap of [undefined,null,{...row.tap,ackIndex:trial.index-1},{...row.tap,cancel:1},
    {...row.tap,down:0},{...row.tap,up:2},{...row.tap,requested:false},{...row.tap,x:1}])
    assert.throws(()=>run({...row,tap}),/Missing, cancelled or repeated Android tap/)
  assert.throws(()=>run({...row,status:'FAIL',reason:'lost input'}),
    {code:'ERR_ASSERTION',actual:'FAIL',expected:'PASS'})
  const other='1'.repeat(40)
  assert.throws(()=>run({...row,sha:other}),{code:'ERR_ASSERTION',actual:other,expected:sha})
  const substituted={...trial,round:trial.round+1}
  assert.throws(()=>run({...row,trial:substituted}),
    {code:'ERR_ASSERTION',actual:substituted,expected:trial})
})

test('a variable display cannot hide an invalid completed memory snapshot',()=>{
  const {row,trial,schedule,assets}=androidRow()
  const status=memory=>verifyCell([{...row,memory}],[trial],schedule,assets).status
  const {idle,settled}=row.memory
  const partial={self:null,children:[],complete:false}
  const check=(a,b)=>status({metric:'pss',idle:a,settled:b})
  const stable=structuredClone(row)
  stable.clock.periods[0]='16666667'
  stable.clock.lastFrameNs='100000802'
  assert.equal(observation(stable,trial,schedule,assets).memory,200)
  stable.memory.settled=partial
  assert.throws(()=>observation(stable,trial,schedule,assets),/incomplete child-process attribution/)
  assert.equal(check(idle,settled),'BLOCKED')
  assert.equal(check(partial,partial),'BLOCKED')
  assert.equal(check(idle,partial),'BLOCKED')
  assert.equal(check(partial,settled),'BLOCKED')
  assert.equal(check(idle,{...settled,children:[]}),'FAIL')
  assert.equal(check({...idle,self:0},partial),'FAIL')
  assert.equal(check(partial,{...settled,self:null}),'FAIL')
  assert.equal(check(idle,{...settled,children:[1,-1]}),'FAIL')
  assert.equal(check(idle,{...settled,children:[1.5,2.5]}),'FAIL')
  assert.equal(check(idle,{...settled,self:100.5,children:[1.5]}),'FAIL')
  assert.equal(check(idle,{...settled,self:Number.MAX_SAFE_INTEGER}),'FAIL')
})

test('display proof requires sampled edge, dispatched input and bounded memory settlement',()=>{
  const entry='1000',body='3000',input='4500',inputDispatch='4600',response='6000'
  const frame=(color,width,lo,hi)=>({color,width,height:48,right:'#ffffff',bottom:'#ffffff',
    samples:1,earliestNs:lo,sampleStartNs:String(Number(lo)+100),latestNs:hi})
  const row={clock:{entry,body,input,inputDispatch,response,apiWait:'0',settled:'5000003000',
    settledEnd:'5000013000',firstFrameNs:'800',firstCallbackNs:'1250',lastFrameNs:'83334135',callbackCount:6,
    periods:Array(5).fill('16666667'),expectedPeriods:Array(5).fill('16666667')},environment:{scale:2},lostInput:0,display:{quantized:true,method:'PixelCopy.window',
    before:frame('#0066ff',240,entry,body),after:frame('#ffaa00',190,input,response)}}
  const trial={version:1,host:'native'}
  const check=r=>timing(r,trial,'android')
  assert.equal(check(row).dispatchNs,100)
  for(const modify of [r=>{delete r.clock.inputDispatch},r=>{r.display.after.right='#000000'},
    r=>{r.clock.inputDispatch='6001'},r=>{r.lostInput=1},r=>{r.display.before.color='#abcdef'},
    r=>{r.display.before.sampleStartNs='4000'},r=>{r.clock.apiWait='100'}]){
    const altered=structuredClone(row)
    modify(altered)
    assert.throws(()=>check(altered))
  }
  assert.equal(check(row).onTime,true)
  row.clock.settled='4999887492' // observed a callback 115508 ns before the five-second mark
  assert.equal(check(row).onTime,false)
  row.clock.settled='5000003000'
  row.clock.settledEnd='5500003000'
  assert.equal(check(row).onTime,true)
  row.clock.settledEnd='5500003001'
  assert.equal(check(row).onTime,false)
})

test('the Android driver never issues a second tap or reuses an acknowledgement',()=>{
  const trial={index:0}
  const pass={trial,status:'PASS'}
  const gate=tapCommand(trial.index)
  let calls=0
  const send=start=>{calls++;start()}
  for (const id of [1,-1,null,'0'])assert.throws(()=>gate.issue(id,send),/Wrong tap trial/)
  assert.equal(calls,0)
  assert.deepEqual(gate.issue(0,send),{tapIndex:0})
  assert.throws(()=>gate.issue(0,send),/Duplicate tap command/)
  gate.queued(0)
  // All other prerequisites must be satisfied. A missing reply must not
  // conceal an incorrect association between two trial indices.
  assert.throws(()=>gate.finish({trial:{index:1},status:'PASS'}),/Wrong tap result/)
  gate.finish(pass)
  assert.throws(()=>gate.finish(pass),/Duplicate tap result/)
  assert.equal(calls,1)

  const interrupted=tapCommand(0)
  assert.throws(()=>interrupted.issue(0,()=>{calls++;throw new Error('focus lost')}),/focus lost/)
  assert.throws(()=>interrupted.issue(0,send),/Duplicate tap command/)
  assert.throws(()=>interrupted.finish(pass),/No successful tap command/)
  const early=tapCommand(0)
  assert.throws(()=>early.finish(pass),/No successful tap command/)
  assert.throws(()=>early.issue(0,send),/Duplicate tap command/)
  assert.throws(()=>early.finish({trial,status:'FAIL'}),/Duplicate tap result/)
  const stopped=tapCommand(0)
  stopped.finish({trial,status:'FAIL',reason:'stopped before input'})
  assert.throws(()=>stopped.issue(0,send),/Duplicate tap command/)
  assert.equal(calls,2)
})

test('a rejected terminal result still seals its trial before another tap can reach the device',()=>{
  const gate=tapCommand(7)
  const row={status:'PASS',trial:{index:7}}
  assert.throws(()=>gate.finish(row),/No successful tap command/)
  let sent=false
  assert.throws(()=>gate.issue(7,start=>{sent=true;start?.()}),/Duplicate tap command/)
  assert.equal(sent,false)
  assert.throws(()=>gate.finish({...row,status:'FAIL'}),/Duplicate tap result/)
})

test('the startup command log separates focus, issue, return and queuing without recording input',()=>{
  const trial={index:12}
  let n=100n
  const make=()=>tapCommand(trial.index,()=>n++)
  const ok=make()
  const failure={trial,status:'FAIL'}
  assert.throws(()=>ok.queued(12),/Invalid tap reply/)
  assert.deepEqual(ok.issue(12,start=>start()),{tapIndex:12})
  assert.throws(()=>ok.queued(0),/Invalid tap reply/)
  assert.throws(()=>ok.queued('12'),/Invalid tap reply/)
  ok.queued(12)
  assert.throws(()=>ok.queued(12),/Invalid tap reply/)
  ok.finish({trial,status:'PASS'})
  const record=ok.receipt()
  assert.deepEqual(record,{index:12,events:[
    ['request','100'],['input','101'],['returned','102'],['reply-queued','103'],['row-pass-claim','104']
  ]})
  record.events[0][0]='changed'
  assert.equal(ok.receipt().events[0][0],'request')
  assert.throws(()=>ok.queued(12),/Invalid tap reply/)
  for(const started of [false,true]){
    const gate=make()
    const fail=start=>{if(started)start();throw new Error('sensitive command data')}
    assert.throws(()=>gate.issue(12,fail),/sensitive command data/)
    assert.throws(()=>gate.issue(12,start=>start()),/Duplicate tap command/)
    assert.throws(()=>gate.queued(12),/Invalid tap reply/)
    gate.finish(failure)
    assert.deepEqual(gate.receipt().events.map(e=>e[0]),
      started?['request','input','input-failed','row-fail']:['request','preflight-failed','row-fail'])
    assert.doesNotMatch(JSON.stringify(gate.receipt()),/sensitive/)
  }
  const silent=make()
  assert.throws(()=>silent.issue(12,()=>{}),/No input command/)
  assert.throws(()=>silent.finish({trial,status:'PASS'}),/No successful tap command/)
  const repeated=make()
  assert.throws(()=>repeated.issue(12,start=>{start();start()}),/Duplicate input command/)
  assert.throws(()=>repeated.queued(12),/Invalid tap reply/)
  const disconnected=make()
  disconnected.issue(12,start=>start())
  assert.throws(()=>disconnected.finish({trial,status:'PASS'}),/No queued tap reply/)
  assert.throws(()=>disconnected.queued(12),/Invalid tap reply/)
  const stopped=make()
  stopped.finish(failure)
  assert.deepEqual(stopped.receipt().events.map(e=>e[0]),['row-fail'])
})

test('the first socket reply belongs to slot zero and is queued only after a successful write',()=>{
  const queued=[]
  const tap={queued:id=>queued.push(id)}
  const writes=[]
  const socket={write(data){writes.push(JSON.parse(data));return false}}
  reply(socket,{index:0},tap)
  assert.deepEqual(queued,[])
  assert.throws(()=>reply({write(){throw new Error('closed')}},{tapIndex:0},tap),/closed/)
  assert.deepEqual(queued,[])
  reply(socket,{tapIndex:0},tap)
  reply(socket,{tapIndex:17},tap)
  assert.deepEqual(queued,[0,17])
  assert.deepEqual(writes,[{ok:true,index:0},{ok:true,tapIndex:0},{ok:true,tapIndex:17}])
})

test('a partial startup dispatch is persisted exactly once without losing the original failure',async()=>{
  const out=mkdtempSync(join(tmpdir(),'dp-taps-'))
  const log=join(out,'android-tap-commands.jsonl')
  const load=()=>readFileSync(log,'utf8').trimEnd().split('\n').map(s=>JSON.parse(s))
  try {
    const tap=tapCommand(0,()=>33n)
    const cause=new Error('raw sensitive command data')
    let calls=0
    await assert.rejects(recordDispatch(out,sha,tap,async()=>{
      tap.issue(0,start=>{calls++;start();throw cause})
    }),e=>e===cause)
    assert.equal(calls,1)
    assert.equal(statSync(log).mode&0o777,0o600)
    const expected={sha,index:0,events:[['request','33'],['input','33'],['input-failed','33']]}
    assert.deepEqual(load(),[expected])
    await assert.rejects(recordDispatch(out,sha,tap,async()=>{}),{code:'EEXIST'})
    assert.deepEqual(load(),[expected])
    const next=tapCommand(1,()=>34n)
    await recordDispatch(out,sha,next,async()=>next.finish({trial:{index:1},status:'FAIL'}))
    assert.deepEqual(load(),[expected,{sha,index:1,events:[['row-fail','34']]}])
    const errors=[]
    const prior=console.error
    try {
      console.error=(...args)=>errors.push(args)
      await assert.rejects(recordDispatch(out,sha,tap,async()=>{throw cause}),e=>e===cause)
    } finally {console.error=prior}
    assert.deepEqual(errors,[['Could not preserve Android command history']])
    assert.deepEqual(load(),[expected,{sha,index:1,events:[['row-fail','34']]}])
  } finally {rmSync(out,{recursive:true,force:true})}
})

test('Android frame endpoints and counted callbacks bind the interval tape',()=>{
  const {row,trial}=androidRow()
  const clock=row.clock
  const verify=changes=>timing({...row,clock:{...clock,...changes}},trial,'android')
  // postOnAnimation can deliver a nominal frame timestamp before entry.
  assert(BigInt(clock.firstFrameNs)<BigInt(clock.entry))
  assert.equal(verify({}).onTime,true)
  const periods=clock.periods.slice()
  periods.splice(1,0,'0')
  const expectedPeriods=[...clock.expectedPeriods,'16666667']
  assert.equal(verify({periods,expectedPeriods,callbackCount:8}).onTime,true)
  const delta=BigInt(clock.lastFrameNs)-BigInt(clock.firstFrameNs)
  const at=last=>({firstFrameNs:String(last-delta),firstCallbackNs:String(last-delta),
    lastFrameNs:String(last)})
  const settled=BigInt(clock.settled)
  assert.equal(verify(at(settled)).onTime,true)
  assert.equal(verify({firstCallbackNs:clock.entry}).onTime,true)
  for(const change of [
    {firstFrameNs:undefined},{lastFrameNs:undefined},{firstCallbackNs:undefined},
    {callbackCount:undefined},{callbackCount:6},{callbackCount:8},{callbackCount:'7'},
    {callbackCount:7.1},{periods,expectedPeriods},{expectedPeriods:expectedPeriods.slice(2)},
    {periods:clock.periods.slice(1),expectedPeriods:clock.expectedPeriods.slice(1),callbackCount:6},
    {firstFrameNs:0},{firstFrameNs:'0',lastFrameNs:String(delta)},{firstFrameNs:'0800'},
    {firstCallbackNs:'999'},{...at(settled),firstCallbackNs:'1000'},
    {firstCallbackNs:String(settled+1n)},{...at(settled+1n)},
    {firstFrameNs:'799'},{firstFrameNs:'801'},{lastFrameNs:String(BigInt(clock.lastFrameNs)-1n)},
    {lastFrameNs:String(BigInt(clock.lastFrameNs)+1n)},
    {periods:['1','2','3','4','5','6'],firstFrameNs:'979',lastFrameNs:'1000'},
    // Keep callback delivery valid so only the non-advancing clock can reject this tape.
    {periods:Array(6).fill('0'),firstFrameNs:'2000',firstCallbackNs:'2020',lastFrameNs:'2000'}
  ]) assert.throws(()=>verify(change),assert.AssertionError,JSON.stringify(change))
})

test('Android frame endpoints use integer nanoseconds beyond Number precision',()=>{
  const {row,trial}=androidRow()
  const shift=by=>{
    const value=structuredClone(row)
    const add=x=>String(BigInt(x)+by)
    for(const k of ['entry','body','input','inputDispatch','response','settled','settledEnd',
      'firstFrameNs','lastFrameNs','firstCallbackNs'])value.clock[k]=add(value.clock[k])
    for(const frame of [value.display.before,value.display.after])
      for(const k of ['earliestNs','latestNs','sampleStartNs'])frame[k]=add(frame[k])
    return value
  }
  const good=shift(2n**54n)
  assert.equal(timing(good,trial,'android').onTime,true)
  for(const key of ['firstFrameNs','lastFrameNs']) {
    const copy=structuredClone(good)
    copy.clock[key]=String(BigInt(copy.clock[key])+1n)
    assert.throws(()=>timing(copy,trial,'android'),assert.AssertionError)
  }
  const max=2n**63n-1n
  const wide=shift(max-BigInt(row.clock.settledEnd))
  assert.equal(timing(wide,trial,'android').onTime,true)
  assert.throws(()=>timing(shift(2n**63n),trial,'android'),assert.AssertionError)
})

test('functional startup rejects a missing or truncated Android frame tape',()=>{
  const {row,trial,schedule,assets}=androidRow()
  row.server.origin='https://127.0.0.1:43443'
  const check=value=>checkFunctional([value],{...schedule,stage:'integration',trials:[trial]},assets)
  assert.equal(check(row).status,'PASS')
  for(const k of ['firstFrameNs','lastFrameNs','firstCallbackNs','callbackCount']) {
    const altered=structuredClone(row)
    delete altered.clock[k]
    assert.throws(()=>check(altered),assert.AssertionError)
    assert.equal(verifyCell([altered],[trial],schedule,assets).status,'FAIL')
  }
})
