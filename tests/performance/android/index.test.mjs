import assert from 'node:assert/strict'
import { test } from 'node:test'
import { cadenceSummary, describeCell } from './cadence.mjs'
import { execFileSync, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { mkdtempSync, writeFileSync, rmSync, appendFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { viewportOf, controlGesture, validateSchedule, verifyAndroid } from './index.mjs'
import { readSceneMemory } from '../../bench-startup/android/control.mjs'
import { device, focused, processSample, physicalSession, SceneNotStarted } from './control.mjs'
import { digest, privateSDK } from './build.mjs'

const observed={bounds:[1080,2424],insets:[0,85,0,185],content:[1078,2152],remainder:[2,2],scale:2.625}
const viewport={width:411,height:820,scale:2.625}
const key='dev.domport.performance.r'+('ab'.repeat(16))
const sha='a'.repeat(40),hash='f'.repeat(64),archive='b'.repeat(64)
const trial={index:914,cell:4,hz:60,host:'native',scene:'render',source:'local',cache:'cold-reset',payloadSHA256:hash}
const schedule={protocol:1,sha,platform:'android',physical:false,stage:'integration',cell:4,viewport,trials:[trial]}

test('the presentation observer is injected only in the private SDK copy',()=>{
  const out=mkdtempSync(join(tmpdir(),'dp-android-observer-'))
  const path='platforms/android/runtime/src/main/kotlin/dev/domport/NativeRuntime.kt'
  const source=new URL('../../../'+path,import.meta.url)
  const original=readFileSync(source,'utf8')
  try{
    privateSDK(out)
    const measured=readFileSync(join(out,'sdk',path),'utf8')
    const hook=readFileSync(new URL('Observation.kt.in',import.meta.url),'utf8')
    assert.equal(measured.replace(hook+'\n',''),original)
    assert.doesNotMatch(original,/measureScene|observeScene/)
    assert.match(measured,/host\.revision == revision/)
    assert.equal(readFileSync(source,'utf8'),original)
  }finally{rmSync(out,{recursive:true,force:true})}
})

test('calibration accepts only one cold WebView launch per remote input',()=>{
  const item={...trial,index:0,cell:0,host:'webview',source:'web',warmup:false,hz:60,key:'streaming',scene:'streaming'}
  const check=(trials,options={})=>validateSchedule({...schedule,schedule:{...schedule,cell:0,calibration:true,trials,...options}})
  check([item,{...item,index:1,scene:'react-tooltip',key:'react-tooltip'}])
  for(const override of [{index:1},{host:'native'},{host:'domport'},{cache:'warm-primed'},
    {cell:1},{source:'local'},{warmup:true}])assert.throws(()=>check([{...item,...override}]))
  assert.throws(()=>check([item,{...item,index:1}]))
  assert.throws(()=>check([item],{calibration:'true'}))
})

test('WebView blocks local network access and only suppresses the exact unauthored icon',()=>{
  const out=mkdtempSync(join(tmpdir(),'dp-web-access-'))
  try {
    const type='dev.domport.performance.WebAccessTest'
    const file=(src,name)=>fileURLToPath(new URL('src/'+src+'/java/dev/domport/performance/'+name+'.java',import.meta.url))
    execFileSync('javac',['-d',out,file('main','WebAccess'),file('test','WebAccessTest')])
    execFileSync('java',['-ea','-cp',out,type])
  } finally { rmSync(out,{force:true,recursive:true}) }
})

test('WebView navigation retires abandoned reads and rejects stale pixels',()=>javaAssertions('PageRead'))

test('Android first content includes the complete child document and generated labels',()=>javaAssertions('ExtraLabels'))

test('Android callback history keeps duplicates, long traces and late delivery separate',()=>javaAssertions('CallbackTimes'))

test('Android window mode follows scene cadence without resizing the viewport',()=>javaAssertions('DisplayModes'))

test('CSS family order and weight axes control the observed native font',()=>javaAssertions('FontStack'))

function javaAssertions(type){
  const out=mkdtempSync(join(tmpdir(),'dp-page-read-'))
  try {
    const file=(src,name)=>fileURLToPath(new URL('src/'+src+'/java/dev/domport/performance/'+name+'.java',import.meta.url))
    execFileSync('javac',['-d',out,file('main',type),file('test',type+'Test')])
    const jvm=spawnSync('java',['-ea','-cp',out,'dev.domport.performance.'+type+'Test'],
      {encoding:'utf8',timeout:30000})
    if(jvm.error)throw jvm.error
    if(jvm.status!==0 && (jvm.status!==1 || !jvm.stderr.includes('java.lang.AssertionError:')))
      throw new Error('Unexpected '+type+'Test failure: '+jvm.stderr)
    assert.equal(jvm.status,0,jvm.stderr)
  } finally { rmSync(out,{force:true,recursive:true}) }
}

test('viewport rounds only after subtracting both cutouts and insets',()=>{
  assert.deepEqual(viewportOf(observed),viewport)
  assert.throws(()=>viewportOf({...observed,remainder:[1,0]}))
  assert.throws(()=>viewportOf({...observed,content:[1080,2153]}))
  assert.throws(()=>viewportOf({...observed,scale:Infinity}))
  assert.deepEqual(controlGesture(observed,[0,0,300,48],'tap'),['tap',394,148])
  assert.throws(()=>controlGesture(observed,[400,5,40,50],'tap'))
  const [name,x1,y1,x2,y2,duration]=controlGesture(observed,[8,112,395,692],'scroll')
  assert.deepEqual([name,x1,x2,duration],['swipe',539,539,200])
  assert(y1>y2)
})

test('scene sampling binds the host and its exact renderer set without saving PIDs',async()=>{
  const services='ACTIVITY MANAGER SERVICES\n'
  const renderer=id=>'  * ServiceRecord{a '+key+'/SandboxedProcessService0}\n'+
    '    app=ProcessRecord{abc '+id+':webview/u0a123}\n'+
    '    Client AppBindRecord{abc ProcessRecord{abc 431:'+key+'/u0a321}}\n'
  const sample=async({before=[37],after=[37],truncated=false}={})=>{
    let n=0
    const result=await readSceneMemory(script=>{
      const commands=script.split('\n')
      assert.equal(commands[0],commands.at(-1))
      assert(commands[0].includes('/proc/431/cmdline') && commands[0].includes(key))
      assert.equal(commands.at(-2),'dumpsys activity services '+key+' || exit 13')
      const ids=n?[431,...before]:[]
      assert.deepEqual(commands.filter(k=>k.startsWith('dumpsys meminfo ')),
        ids.map(id=>'dumpsys meminfo --local '+id+' || exit 12'))
      const seen=n++?after:before
      const body=ids.map((_,i)=>'TOTAL PSS: '+(100+i)+'\n__DOMPORT_MEMORY_BOUNDARY__\n')
      if(truncated)body.pop()
      return body.join('')+services+seen.map(renderer).join('')
    },key,431,id=>id===37?hash:archive)
    assert.equal(n,2)
    return processSample({...result,host:'webview',key:'settled',primed:false})
  }
  const row=await sample()
  assert.equal(row.complete,true)
  assert.equal(row.self,100*1024)
  assert.deepEqual(row.children,[101*1024])
  assert.deepEqual(row.bindingsBefore,[hash])
  assert.deepEqual(row.bindingsAfter,[hash])
  assert.equal((await sample({after:[38]})).complete,false)
  assert.equal((await sample({before:[],after:[]})).complete,false)
  await assert.rejects(sample({truncated:true}),/Incomplete Android PSS/)
  await assert.rejects(readSceneMemory(()=>assert.fail(),key+';echo',431,String))
  await assert.rejects(readSceneMemory(()=>assert.fail(),key,'431; echo',String))
})

test('fractional physical edges never add a CSS pixel to the common viewport',()=>{
  const actual={bounds:[1080,2424],insets:[0,142,0,63],content:[1078,2218],remainder:[2,1],scale:2.625}
  const measured=viewportOf(actual)
  assert.deepEqual(measured,{width:411,height:845,scale:2.625})
  assert.deepEqual(actual.content.map(pixels=>Math.ceil(pixels/actual.scale)),[411,845])
  // A prior Pixel 9 capture occupied 1079 px, causing WebView innerWidth=412.
  assert.throws(()=>viewportOf({...actual,content:[1079,2218],remainder:[1,1]}))
  const integer={bounds:[1080,2400],insets:[0,81,0,120],content:[1080,2199],remainder:[0,0],scale:3}
  assert.deepEqual(viewportOf(integer),{width:360,height:733,scale:3})
})

test('exact focused display and fresh test package guard physical input',()=>{
  const activity='dev.domport.performance.MainActivity'
  const sample=(id=key,d=0)=>'Display: mDisplayId='+d+'\n mCurrentFocus=Window{1ad u0 '+id+'/'+activity+'}\n'
  assert(focused(sample(),key))
  assert(!focused(sample()+sample(),key))
  assert(!focused(sample(key,1),key))
  assert(!focused(sample(key+'0'),key))
  assert.throws(()=>focused(sample(),'dev.domport.performance'))
  assert.throws(()=>device({platform:'android',physical:false,stage:'candidate'}))
  assert.throws(()=>device({platform:'ios',physical:false,stage:'integration'}))
})

test('an occupied handset stops a scene before installation or launch without exposing the active app',async()=>{
  const home='dev.launcher/.Home'
  const display=(name,n=0)=>'Display: mDisplayId='+n+'\n mCurrentFocus=Window{1 u0 '+name+'}\n'
  const landing=display('dev.launcher/dev.launcher.Home')
  const other=display('another.package/.PrivateActivity')
  let current=landing, target=home, installs=0, launches=0
  const io={command:op=>op==='cmd'?target:current}
  const install=async begin=>{
    installs++
    await begin({launch:()=>{launches++}})
  }
  const blocked=error=>error instanceof SceneNotStarted && error.code==='DOMPORT_UNAVAILABLE' &&
    error.message==='Home screen unavailable before Android scene'
  const run=body=>physicalSession(io,install,body,0)
  await assert.rejects(run(begin=>{
    current=other
    return begin()
  }),blocked)
  assert.equal(installs,1)
  assert.equal(launches,0)
  for(current of [other,'',landing+landing,display(home,1)]) {
    await assert.rejects(run(begin=>begin()),blocked)
    assert.equal(installs,1)
  }
  current=landing
  target=''
  await assert.rejects(run(begin=>begin()),blocked)
  assert.equal(installs,1)
  assert.equal(launches,0)
  target=home
  await assert.rejects(run(async begin=>{
    await begin()
    current=other
    await begin()
  }),blocked)
  assert.equal(installs,2)
  assert.equal(launches,1)
})

test('renderer joins require the same attributable processes on both sides of PSS',()=>{
  const args={self:2048,first:[9,17],last:[9,17],children:[108,304],host:'webview',key:'settled'}
  const proof=processSample(args)
  assert.equal(proof.complete,true)
  assert.equal(proof.boundBefore,proof.boundAfter)
  assert.equal(processSample({...args,first:[9,18]}).complete,false)
  assert.equal(processSample({...args,last:null}).complete,false)
  assert.equal(processSample({...args,children:[108,null]}).complete,false)
  assert.equal(processSample({...args,first:[],last:[],children:[]}).complete,false)
  assert.equal(processSample({...args,key:'idle'}).complete,false)
  assert.equal(processSample({...args,key:'idle',primed:true}).complete,true)
  assert.equal(processSample({...args,host:'domport'}).complete,false)
})

function receipt(){
  const point=(start,end,pixelSHA256)=>({earliestNs:start,sampleStartNs:start,latestNs:end,pixelSHA256,
    text:'',rect:[0,0,300,48],pixelBounds:[0,0,788,126],ink:20,samples:1})
  const sample=processSample({first:[],last:[],self:987,children:[],host:'native',key:'idle'})
  const controls={bounds:observed,idle:sample,settled:sample,tap:{rect:[0,0,300,48],gesture:['tap',394,148]}}
  const row={trial,sha,status:'PASS',cleanProfile:true,payloadSHA256:hash,tap:{x:150,y:24},observed,
    environment:{scale:2.625,viewport:[411,820],observed,content:[...observed.content],faces:[],fonts:[],glyphs:[]},
    memory:{metric:'pss',idle:sample,settled:sample},display:{method:'PixelCopy.window',
      before:point('5','10',hash),after:point('20','30',archive),change:{before:hash,after:archive}},
    contacts:[{phase:'down',hardwareNs:'12',dispatchNs:'13',x:150,y:24},{phase:'up',hardwareNs:'15',dispatchNs:'16',x:150,y:24}],
    windowFrames:[{vsyncNs:'12',adjustedNs:'14',durationNs:'6',layoutNs:'1',drawNs:'2',swapNs:'1',dropped:0}],
    counters:{presentedFrames:1,vsyncs:2},unavailable:[],
    clock:{periods:['1','0','1'],expectedPeriods:['16666667','16666667','16666667'],
      cadence:{hz:60,requestedMode:4,frames:['3','4','4','5'],arrivals:['4','6','7','9'],
        modes:[4,4,9,9],modeMilliHz:[120000,120000,59940,59940]},entry:'1',body:'10',input:'15',inputDispatch:'16',response:'30',settled:'5000000010',settledEnd:'5000000020'}}
  return {row,controls}
}

test('Android callback diagnostics distinguish switching from nearby and steady intervals',()=>{
  const start=9007199254740993n
  // A 120 Hz callback can arrive just before half of the previous 60 Hz
  // period. It represents one callback at the requested rate.
  const change=cadenceSummary({input:String(start),periods:['8333333'],expectedPeriods:['16666667'],
    cadence:{hz:120,frames:[String(start),String(start+8333333n)],modes:[3,1],modeMilliHz:[60000,120000]}})
  assert.deepEqual(change.outside,{transition:0,adjacent:0,stable:0})
  const cases=[
    // name, callback periods, expected periods, modes, nominal rates,
    // changes (expected/mode/rate), outliers (at/adjacent/stable), duplicates
    ['rate change',[16666667,8333333,16666667],[16666667,16666667,16666667],
      [3,3,4,4],[60000,60000,120000,120000],[0,1,1],[1,0,0],0],
    ['same rate, new mode',[16666667,18000000,16666667,16666667],[16666667,16666667,16666667,16666667],
      [3,3,3,4,4],[60000,60000,60000,60000,60000],[0,1,0],[0,1,0],0],
    ['duplicate and missed callbacks',[0,33333333,50000000,54000000],[16666667,16666667,16666667,16666667],
      [3,3,3,3,3],[60000,60000,60000,60000,60000],[0,0,0],[0,0,1],1],
    ['one interval adjacent to two changes',[16666667,18000000,16666667],[16666667,16666667,16666667],
      [3,3,3,3],[60000,120000,120000,60000],[0,0,2],[0,1,0],0],
    ['expected period change',[16666667,8333333,16666667],[16666667,8333333,8333333],
      [3,3,3,3],[60000,60000,60000,60000],[1,0,0],[1,1,0],0],
    ['inclusive endpoints',[17500000,17500001,47500000],[16666667,16666667,16666667],
      [3,3,3,3],[60000,60000,60000,60000],[0,0,0],[0,0,1],0]
  ]
  for(const [name,periods,expected,modes,modeMilliHz,changes,bad,duplicates] of cases){
    let t=start
    const frames=[String(t),...periods.map(p=>String(t+=BigInt(p)))]
    const report=cadenceSummary({cadence:{hz:60,frames,modes,modeMilliHz},input:String(start+20_000_000n),
      periods:periods.map(String),expectedPeriods:expected.map(String)})
    assert.equal(report.intervals,periods.length,name)
    assert.equal(report.duplicates,duplicates,name)
    assert.deepEqual(Object.values(report.changes),changes,name)
    assert.deepEqual(Object.values(report.outside),bad,name)
    if(name==='one interval adjacent to two changes'){
      assert.deepEqual(report.transitions,[
        {interval:0,relativeNs:'-3333333',fromMilliHz:60000,toMilliHz:120000},
        {interval:2,relativeNs:'31333334',fromMilliHz:120000,toMilliHz:60000}
      ])
    }
  }
})

test('Android callback diagnostics retain failed trials and authenticate input bytes',()=>{
  const out=mkdtempSync(join(tmpdir(),'dp-cadence-'))
  try {
    const {row,controls}=receipt()
    const failed={trial:{...trial,index:915,host:'webview'},sha,status:'FAIL',reason:'No frame'}
    const plan={...schedule,trials:[row.trial,failed.trial]}
    const header={...plan,binary:hash,archive}
    delete header.trials
    const save=(path,...rows)=>{
      const body=rows.map(r=>JSON.stringify(r)+'\n').join('')
      writeFileSync(join(out,path),body)
      return {path,sha256:digest(body)}
    }
    const record={binary:hash,archive,count:2,cell:schedule.cell,
      plan:save('schedule.json',plan),trials:save('trials.jsonl',row,failed),
      sources:save('android-samples.jsonl',header,{row,controls},{row:failed,controls:{}})}
    save('record.json',record)
    const report=describeCell(out)
    assert.deepEqual(report,{sha,cell:4,diagnostic:true,trials:[
      {index:914,host:'native',status:'PASS',cadence:cadenceSummary(row.clock)},
      {index:915,host:'webview',status:'FAIL',cadence:null}
    ]})
    for(const name of ['schedule.json','trials.jsonl','android-samples.jsonl']){
      const path=join(out,name),original=readFileSync(path)
      appendFileSync(path,' ')
      assert.throws(()=>describeCell(out),assert.AssertionError)
      writeFileSync(path,original)
    }
  } finally { rmSync(out,{recursive:true,force:true}) }
})

test('offline verification binds global indices, input, image change, bounds and OS samples',()=>{
  const out=mkdtempSync(join(tmpdir(),'dp-measure-test-'))
  try {
    const raw=join(out,'android-samples.jsonl')
    const prepare=({row,controls},plan=schedule)=>{
      const header={...plan,binary:hash,archive}
      delete header.trials
      const bytes=[header,{row,controls}].map(v=>JSON.stringify(v)+'\n').join('')
      writeFileSync(raw,bytes)
      const record={binary:hash,archive,count:1,sources:{path:'android-samples.jsonl',sha256:digest(bytes)}}
      return ()=>verifyAndroid({out,record,rows:[row],schedule:plan})
    }
    const sample=receipt()
    const run=prepare(sample)
    assert.deepEqual(run(),[sample.row])
    appendFileSync(raw,'\n')
    assert.throws(run)
    // Device uptime can exceed the exactly representable range of JS
    // numbers. Even then a real 1 ns interval must not become a duplicate.
    const late=structuredClone(receipt())
    const lateClock=late.row.clock
    const shift=value=>(2n**53n+BigInt(value)).toString()
    for(const field of ['frames','arrivals']){
      lateClock.cadence[field]=lateClock.cadence[field].map(shift)
    }
    lateClock.settled=shift(lateClock.settled)
    lateClock.settledEnd=shift(lateClock.settledEnd)
    assert.deepEqual(prepare(late)(),[late.row])
    lateClock.periods[0]='0'
    late.row.counters.vsyncs--
    assert.throws(prepare(late),/Frame interval disagrees with trace/)
    const web=structuredClone(receipt())
    web.row.trial.host='webview'
    const webPlan={...schedule,trials:[web.row.trial]}
    web.row.environment.fonts=[hash]
    web.row.environment.faces=[{sourceSHA256:hash,decodedSHA256:archive}]
    web.row.environment.glyphs=[{source:'webview-css-and-os-shape',fonts:[hash],count:3,
      weight:625,italic:true,cssWeight:625,cssItalic:true,fontSize:16,skewX:0,fakeBold:false,
      dom:{language:'en',direction:'ltr',fragments:1,width:19,exclusion:null,textSHA256:archive},
      paintLanguage:'en',measureLanguage:'en',canvasLanguage:'en',direction:'ltr',kerning:'auto',
      glyphSHA256:hash,textSHA256:archive,variationSettings:"'wght' 625, 'ital' 1",
      instances:[{sourceSHA256:hash,decodedSHA256:archive,weight:625,slant:1,ttcIndex:0,
        axes:[{tag:'wght',value:625}]}],browserAdvance:19,advance:19,faceAvailable:true,
      raster:{width:138,height:172,baseline:84,size:42,scale:2.625,advance:49.875,ink:true,matched:true,pixelSHA256:archive,
        candidates:[{files:[hash],advance:49.875,hinting:1,variation:false,linear:true,pixelSHA256:archive},
          {files:[hash],advance:49.875,hinting:0,variation:false,linear:false,pixelSHA256:hash}]}}]
    web.row.memory.settled=web.controls.settled=processSample({self:2048,first:[hash],last:[hash],
      children:[212],host:'webview',key:'settled'})
    web.row.display.control={...web.row.display.before}
    for(const phase of ['before','control','after']){
      Object.assign(web.row.display[phase],{viewport:[411,820],scale:2.625})
    }
    assert.deepEqual(prepare(web,webPlan)(),[web.row])
    for(const change of [
      g=>{delete g.raster.scale},g=>{g.raster.scale=2.8125},g=>{g.fontSize+=0.01},
      g=>{delete g.raster.advance},g=>{g.raster.advance=19},g=>{g.browserAdvance+=1/1024},
      g=>{g.raster.width=55},g=>{g.raster.candidates[0].advance=19},
      g=>{g.raster.candidates[0].advance+=1/32},
      g=>{g.raster.candidates[1].advance=-1},
      g=>{
        // Internally consistent evidence from another display.
        Object.assign(g.raster,{scale:2.8125,size:45,advance:53.4375,width:148,height:184,baseline:90})
        for(const candidate of g.raster.candidates)candidate.advance=g.raster.advance
      },
      g=>{delete g.dom},g=>{delete g.dom.exclusion},g=>{g.dom.width=19.25},
      g=>{g.dom.width=19+1/64+0.0001},g=>{g.dom.width=-19},g=>{g.dom.fragments=2},
      g=>{g.dom.textSHA256=hash},g=>{g.dom.language='ko'},g=>{g.dom.direction='rtl'},
      g=>{g.paintLanguage='en,ko'},g=>{g.canvasLanguage='ko'},g=>{g.measureLanguage='ko'},
      g=>{g.direction='rtl'},g=>{g.dom.exclusion='unverified'},g=>{g.dom.exclusion='fragments'},
      g=>{delete g.kerning},g=>{delete g.dom.language},g=>{delete g.measureLanguage},
    ]){
      const changed=structuredClone(web)
      change(changed.row.environment.glyphs[0])
      assert.throws(prepare(changed,webPlan))
    }
    const diagnostic=structuredClone(web)
    diagnostic.row.environment.glyphs[0].dom.width=19+1/64
    assert.deepEqual(prepare(diagnostic,webPlan)(),[diagnostic.row])
    diagnostic.row.environment.glyphs[0].dom.width=19.25
    diagnostic.row.unavailable.push('WebView text observation differs from the document range')
    assert.deepEqual(prepare(diagnostic,webPlan)(),[diagnostic.row])
    // A valid mismatch must not hide malformed metadata on a later run.
    const later=structuredClone(diagnostic)
    later.row.environment.glyphs.push(structuredClone(web.row.environment.glyphs[0]))
    const last=later.row.environment.glyphs.at(-1)
    last.paintLanguage='ko,en-US'
    assert.deepEqual(prepare(later,webPlan)(),[later.row])
    for(const [key,value] of [['measureLanguage',42],['paintLanguage',null],['canvasLanguage',false],['paintLanguage',' ']]){
      const changed=structuredClone(later)
      changed.row.environment.glyphs.at(-1)[key]=value
      assert.throws(prepare(changed,webPlan),assert.AssertionError)
    }
    const wrapped=structuredClone(web)
    Object.assign(wrapped.row.environment.glyphs[0].dom,{width:10,fragments:2,exclusion:'fragments'})
    assert.deepEqual(prepare(wrapped,webPlan)(),[wrapped.row])
    const unmatched=structuredClone(web)
    const mask=unmatched.row.environment.glyphs[0].raster
    mask.matched=false
    mask.candidates[0].pixelSHA256=hash
    assert.throws(prepare(unmatched,webPlan))
    unmatched.row.unavailable.push('WebView glyph raster could not be bound to one native font file set')
    assert.deepEqual(prepare(unmatched,webPlan)(),[unmatched.row])
    const bound=structuredClone(unmatched)
    bound.row.unavailable.pop()
    bound.row.environment.glyphs[0].raster.binding={pixelSHA256:archive,textSHA256:archive,
      size:42,weight:625,italic:true,advance:49.875,matched:true,language:'en',direction:'ltr',kerning:'auto',
      files:[{decodedSHA256:archive,ttcIndex:0,sfntSHA256:archive,resizedSHA256:hash,range:'1 1000'}]}
    assert.deepEqual(prepare(bound,webPlan)(),[bound.row])
    // Even a failed raster comparison must describe a possible measurement.
    const failed=structuredClone(bound)
    const binding=failed.row.environment.glyphs[0].raster.binding
    Object.assign(binding,{pixelSHA256:hash,matched:false,advance:0,direction:'rtl'})
    failed.row.unavailable.push('WebView glyph raster could not be bound to one native font file set')
    assert.deepEqual(prepare(failed,webPlan)(),[failed.row])
    for(const [key,value] of [['language',42],['language',''],['size',0],['size',-1],['advance',-1],
      ['direction','sideways'],['kerning','unset']]){
      const changed=structuredClone(failed)
      changed.row.environment.glyphs[0].raster.binding[key]=value
      assert.throws(prepare(changed,webPlan),assert.AssertionError)
    }
    const system=structuredClone(bound)
    const glyph=system.row.environment.glyphs[0]
    system.row.environment.faces=[]
    glyph.instances[0].decodedSHA256=hash
    glyph.instances[0].systemPostScript='ExampleSans-Regular'
    const lookup=glyph.raster.binding
    lookup.byteReplay={pixelSHA256:hash,advance:49.875}
    lookup.files[0].decodedSHA256=hash
    lookup.files[0].local={name:'ExampleSans-Regular',loaded:true,missingRejected:true,uniqueFaces:1}
    assert.deepEqual(prepare(system,webPlan)(),[system.row])
    const fixed=structuredClone(system)
    const regular=fixed.row.environment.glyphs[0]
    regular.instances[0].axes=[]
    regular.instances[0].weight=400
    regular.raster.binding.files[0].range='400'
    assert.deepEqual(prepare(fixed,webPlan)(),[fixed.row])
    regular.raster.binding.files[0].range='1 1000'
    assert.throws(prepare(fixed,webPlan))
    for(const edit of [
      g=>{g.raster.binding.files[0].range='400'},
      g=>{g.raster.binding.files[0].local.loaded=false},
      g=>{g.raster.binding.files[0].local.name='OtherFace'},
      g=>{g.raster.binding.files[0].local.missingRejected=false},
      g=>{g.raster.binding.files[0].local.uniqueFaces=2},
      g=>{g.raster.binding.files[0].denied='ExampleSans-Regular'},
      g=>{delete g.raster.binding.byteReplay},
      g=>{g.raster.binding.byteReplay.advance=-1},
      g=>{g.instances[0].axes[0].value=620},
      g=>{g.instances[0].systemPostScript='DifferentName'},
    ]){
      const changed=structuredClone(system)
      edit(changed.row.environment.glyphs[0])
      assert.throws(prepare(changed,webPlan))
    }
    const alias=structuredClone(bound)
    const copy=alias.row.environment.glyphs[0]
    copy.raster.binding.files[0].local=lookup.files[0].local
    copy.instances[0].systemPostScript=lookup.files[0].local.name
    copy.raster.binding.byteReplay=lookup.byteReplay
    assert.throws(prepare(alias,webPlan))
    for(const mutate of [
      b=>{b.language='ko'},b=>{b.direction='rtl'},b=>{b.kerning='none'},
      b=>{b.pixelSHA256=hash},b=>{b.textSHA256=hash},b=>{b.size=15},b=>{b.weight=600},
      b=>{b.size+=0.25},b=>{b.advance+=1/32},
      b=>{b.italic=false},b=>{b.advance=21},b=>{b.files[0].decodedSHA256=hash},
      b=>{b.files[0].ttcIndex=1},b=>{b.files=[]},b=>{b.files[0].resizedSHA256=archive},
    ]){
      const changed=structuredClone(bound)
      mutate(changed.row.environment.glyphs[0].raster.binding)
      assert.throws(prepare(changed,webPlan))
    }
    for(const mutate of [
      r=>{r.instances=[]},
      r=>{r.italic=2},
      r=>{r.cssWeight=0},
      r=>{r.instances[0].weight=1001},
      r=>{r.instances[0].decodedSHA256=hash},
      r=>{r.instances[0].ttcIndex=-1},
      r=>{r.instances[0].axes.push({tag:'wght',value:400})},
      r=>{r.source='android-text-paint'},
      r=>{delete r.raster},
      r=>{r.raster.matched=false},
      r=>{r.raster.width++},
      r=>{r.raster.ink=false},
      r=>{r.raster.candidates[0].pixelSHA256=hash},
      r=>{r.raster.candidates[0].advance+=1/32},
      r=>{r.raster.candidates[0].files=[archive]},
      r=>{r.raster.candidates[1].files=[archive];r.raster.candidates[1].pixelSHA256=archive},
    ]){
      const changed=structuredClone(web)
      mutate(changed.row.environment.glyphs[0])
      assert.throws(prepare(changed,webPlan))
    }
    for(const phase of ['before','control','after']){
      const changed=structuredClone(web)
      changed.row.display[phase].viewport[0]=412
      assert.throws(prepare(changed,webPlan),/WebView inner dimensions/)
    }
    for(const mutation of [
      s=>{s.row.trial={...trial,index:0}},
      s=>{s.row.display.change.before=s.row.display.change.after},
      s=>{s.row.clock.settled='4999999999'},
      s=>{s.controls.idle={...s.controls.idle,self:48}},
      s=>{s.controls.tap.gesture[1]++},
      s=>{s.row.contacts.pop()},
      s=>{s.row.observed={...s.row.observed,content:[1079,2152]}},
      s=>{s.row.environment.content[1]++},
      s=>{s.row.calibration={before:{}}},
      s=>{s.row.calibrationScripts={before:hash}},
      s=>{s.row.display.after.pixelBounds[2]=500},
      s=>{s.row.counters.presentedFrames=s.row.counters.vsyncs},
      s=>{s.row.windowFrames[0].dropped=1},
      s=>{s.row.windowFrames[0].adjustedNs='5000000021'},
      s=>{s.row.clock.cadence.hz=120},
      s=>{s.row.clock.cadence.hz=59.94},
      s=>{s.row.clock.cadence.modeMilliHz[1]=Number.MAX_SAFE_INTEGER+1},
      s=>{s.row.clock.cadence.requestedMode=-1},
      s=>{s.row.clock.cadence.arrivals[0]='2'},
      s=>{s.row.clock.cadence.arrivals[1]='3'},
      s=>{s.row.clock.cadence.arrivals[2]='5'},
      s=>{s.row.clock.cadence.arrivals[3]='5000000021'},
      s=>{s.row.clock.cadence.frames.splice(2,1)},
      s=>{s.row.clock.cadence.frames[2]='5'},
      s=>{s.row.clock.cadence.modeMilliHz[1]=0},
      s=>{s.row.clock.cadence.modes[1]=-1},
      s=>{s.row.clock.cadence.modes.pop()},
      s=>{s.row.clock.cadence.arrivals.pop()},
      s=>{s.row.clock.cadence.modeMilliHz.pop()},
      s=>{s.row.clock.cadence.frames[1]=4},
      s=>{s.row.clock.expectedPeriods.pop()},
      s=>{s.controls.idle.bindingsAfter=[archive]},
    ]) {
      const changed=structuredClone(receipt())
      mutation(changed)
      assert.throws(prepare(changed))
    }
    const failure={row:{trial,status:'FAIL',reason:'No frame',sha},controls:{}}
    assert.deepEqual(prepare(failure)(),[failure.row])
  } finally { rmSync(out,{recursive:true,force:true}) }
})
