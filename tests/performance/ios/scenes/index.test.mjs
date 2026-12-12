import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { git } from '../../../harness/log.mjs'
import { calibrationInput, instrument, viewportIOS } from './index.mjs'
import { save, verifyIOS, viewportOf } from './verify.mjs'

const sha='f'.repeat(40)
const position={bounds:[393.5,900],insets:[0,46,0,34],content:[0,46,393,820],remainder:[.5,0],scale:3}
const viewport={width:393,height:820,scale:3}
const ms=n=>String(n*1e6)
const folder=t=>{
  const out=mkdtempSync(join(tmpdir(),'domport-scenes-unit-'))
  t.after(()=>rmSync(out,{force:true,recursive:true}))
  return out
}

test('calibration assets cannot enter measured or mixed-host schedules',()=>{
  const first={host:'webview',source:'web',key:'react',cache:'cold-reset',warmup:false}
  const trials=[first,{...first,key:'streaming'}]
  assert.deepEqual(calibrationInput({trials}),[])
  assert.deepEqual(calibrationInput({trials,calibration:true}),['calibration.json'])
  for(const altered of [{host:'native'},{host:'domport'},{cache:'warm-primed'},{warmup:true},{source:'local'}]) {
    assert.throws(()=>calibrationInput({trials:[{...first,...altered}],calibration:true}))
  }
  assert.throws(()=>calibrationInput({trials:[first,first],calibration:true}))
})

test('the viewport is measured inside system insets with the fractional remainder retained',()=>{
  assert.deepEqual(viewportOf(position),viewport)
  assert.throws(()=>viewportOf({...position,content:[0,0,393,820]}))
  assert.throws(()=>viewportOf({...position,remainder:[0,0]}))
})

test('missing physical selection blocks the driver before compilation',async t=>{
  const out=folder(t)
  const old=process.env.DOMPORT_PHYSICAL_RUN
  delete process.env.DOMPORT_PHYSICAL_RUN
  try {
    await assert.rejects(viewportIOS({out,sha:git('rev-parse','HEAD'),platform:'ios',physical:true,stage:'w13'}),
      {code:'DOMPORT_UNAVAILABLE'})
  } finally {
    if(old!==undefined)process.env.DOMPORT_PHYSICAL_RUN=old
  }
})

test('temporary pointer timing surrounds only the single real dispatch',t=>{
  const root=folder(t)
  const temp=join(root,'Runtime/DocumentThread.swift')
  const original=readFileSync(new URL('../../../../platforms/ios/Runtime/DocumentThread.swift',import.meta.url),'utf8')
  mkdirSync(join(root,'Runtime'))
  writeFileSync(temp,original)
  const runtime=join(root,'Runtime/DomportDocumentRuntime.swift')
  const originalRuntime=readFileSync(new URL('../../../../platforms/ios/Runtime/DomportDocumentRuntime.swift',import.meta.url),'utf8')
  assert(!originalRuntime.includes('dp_scene_observe'))
  writeFileSync(runtime,originalRuntime)
  instrument(root)
  const observed=readFileSync(runtime,'utf8')
  assert.equal(observed.match(/dp_scene_observe\(/g).length,1)
  assert.match(observed,/dp_release_buffer\(buffer.token\)/)
  assert.match(observed,/inbox.send\(\.scene/)
  assert.match(readFileSync(temp,'utf8'),/case \.scene\(let observation\):\s+observation.read\(handle\)\s+return/)
  const code=readFileSync(temp,'utf8')
  assert.equal(code.match(/dp_pointer\(handle, sample\)/g).length,1)
  assert(code.indexOf('let pointerStart')<code.indexOf('dp_pointer(handle, sample)'))
  assert(code.indexOf('phase: "pointerDown"')>code.indexOf('dp_pointer(handle, sample)'))
  writeFileSync(temp,original+original)
  assert.throws(()=>instrument(root))
})

function capture(t, change=()=>{}) {
  const out=folder(t)
  mkdirSync(join(out,'ios'))
  const metadata={binary:'a'.repeat(64),archive:'b'.repeat(64),appId:'dev.domport.scenes.r'+'a'.repeat(16),
    sha,physical:false,stage:'integration'}
  const trial={index:123,cell:7,host:'domport',scene:'scroll-200ms'}
  const schedule={sha,physical:false,stage:'integration',trials:[trial],cell:7,viewport,platform:'ios'}
  function marker(hex,lower,at) {
    return {viewport:[393,820],deviceScale:3,documentScale:1,visualViewport:[393,820],
      earliestNs:ms(lower),sampleStartNs:ms(at-2),latestNs:ms(at),
      samples:1,ink:200,rect:[0,0,190,48],pixelSHA256:hex.repeat(64),regionSHA256:hex.repeat(64)}
  }
  const raw = {
    trial,sha,status:'PASS',observed:position,
    environment:{viewport:[393,820],scale:3,fonts:[],glyphs:[],webGlyphs:[],faces:[]},
    clock:{entry:ms(100),body:ms(200),input:ms(300),inputDispatch:ms(302),
      response:ms(360),settled:ms(5200),settledEnd:ms(5202)},
    contacts:[{phase:0,hardwareNs:ms(250),dispatchNs:ms(251),x:90,y:25},
      {phase:3,hardwareNs:ms(300),dispatchNs:ms(302),x:90,y:25}],
    timebase:{startNs:ms(110),endNs:ms(111),mediaNs:ms(110),uptimeNs:ms(111),displayNs:ms(99)},
    tap:{x:90,y:25},
    display:{method:'XCUIApplication.screenshot',quantized:true,before:marker('1',100,200),after:marker('2',300,360),
      change:{before:'1'.repeat(64),after:'2'.repeat(64),rect:[0,0,190,48]}},
    memory:{metric:'phys_footprint',idle:{pid:3,children:[],self:12000,complete:true,time:ms(99)},
      settled:{pid:3,children:[],self:13000,complete:true,time:ms(5201)}},
    scroll:{start:ms(400),end:ms(611),frames:2,touchNs:ms(398),offsetBefore:1,offsetAfter:25,
      samples:[{time:ms(410),callback:ms(412),offset:1},{time:ms(430),callback:ms(432),offset:25}],
      receipt:{source:'dp_pointer',durationNs:ms(211),viewId:5,sequence:2}}
  }
  change(raw)
  const original=[save(out,'ios/row-123.json',raw)]
  const sources=save(out,'ios/sources.json',{protocol:1,metadata,viewport,cell:7,original,instruments:null})
  return {out,schedule,rows:[structuredClone(raw)],record:{...metadata,sources,count:1}}
}

test('global trial indices survive archive replay and every copy is checked',t=>{
  const input=capture(t)
  assert.deepEqual(verifyIOS(input),input.rows)
  input.rows[0].clock.body=ms(180)
  assert.throws(()=>verifyIOS(input),/substituted/)
  writeFileSync(join(input.out,'ios/row-123.json'),'{}')
  assert.throws(()=>verifyIOS(input),/changed/)
})

test('matching claimed copies cannot substitute for observed pixels, touches or motion', t=>{
  for (const change of [
    row=>{row.display.change.before=row.display.change.after},
    row=>{row.clock.input=row.clock.inputDispatch},
    row=>{row.contacts[0].x=100},
    row=>{row.scroll.samples.reverse()},
    row=>{row.scroll.receipt.durationNs=ms(5)},
    row=>{row.memory.settled.children=[1]},
    row=>{row.timebase.mediaNs=ms(5)}
  ]) assert.throws(()=>verifyIOS(capture(t,change)))
})

test('a WK raster needs one matching native face set and measured advances', t => {
  const raster='5'.repeat(64),file='3'.repeat(64)
  const browser=(row,alter=()=>{})=>{
    row.trial={...row.trial,host:'webview',scene:'hangul-paragraph'}
    row.environment.fonts=[file]
    row.environment.glyphs=[{count:3,fonts:[file],glyphSHA256:raster,postScriptName:'ObservedFont',
      weightAxis:500,italic:false,size:18}]
    row.environment.faces=[{sourceSHA256:file,decodedSHA256:'1'.repeat(64)}]
    row.environment.webGlyphs=[{
      width:40,height:40,advance:22,matched:true,loaded:true,ink:true,fontWeight:500,italic:false,
      fontSHA256:'6'.repeat(64),pixelSHA256:raster,
      candidates:[{files:[file],names:['ObservedFont'],advance:22,pixelSHA256:raster}]
    }]
    row.memory.idle.complete=false
    row.memory.settled.complete=false
    row.unavailable=[]
    alter(row.environment.webGlyphs[0])
  }
  const web=(alter)=>{
    const data=capture(t,row=>browser(row,alter))
    data.schedule.trials[0]=data.rows[0].trial
    return data
  }
  assert.equal(verifyIOS(web())[0].environment.fonts[0],file)
  const mixedScript=edit=>web(run=>{
    const [face]=run.candidates
    run.candidates=[{...face,kerning:'auto',advance:682.54375},
      {...face,kerning:'none',advance:682.8328125}]
    run.advance=682.832763671875
    edit?.(run)
  })
  assert.equal(verifyIOS(mixedScript())[0].environment.webGlyphs[0].matched,true)
  for(const edit of [
    run=>{run.candidates[1].pixelSHA256='4'.repeat(64)},
    run=>{run.candidates[1].advance+=0.02},
    run=>{run.candidates[1].kerning='unmeasured'},
    run=>{run.candidates.push({...run.candidates[1],kerning:'auto',files:['8'.repeat(64)]})}
  ])assert.throws(()=>verifyIOS(mixedScript(edit)))
  for(const edit of [
    row=>{row.environment.faces.push({...row.environment.faces[0]})},
    row=>{row.environment.glyphs=[]},
    row=>{row.environment.glyphs[0].size=0},
    row=>{row.display.before.deviceScale=7.3134},
    row=>{row.display.after.documentScale=0.41},
    row=>{row.display.before.visualViewport=[980,1897]}
  ]) {
    const data=capture(t,row=>{browser(row);edit(row)})
    data.schedule.trials[0]=data.rows[0].trial
    assert.throws(()=>verifyIOS(data))
  }
  for(const edit of [
    run=>{run.fontWeight=0},
    run=>{run.italic=1},
    run=>{run.loaded=false},
    run=>{run.candidates[0].advance=23},
    run=>{run.pixelSHA256='9'.repeat(64)},
    run=>{run.candidates.push({...run.candidates[0],files:['8'.repeat(64)]})}
  ])assert.throws(()=>verifyIOS(web(edit)))
})

test('offline calibration binds each device phase, script and screen observation', t => {
  function fixture(edit=()=>{}) {
    const input=capture(t,row=>{
      row.trial={...row.trial,host:'webview',source:'web',scene:'plain-mpa',cache:'cold-reset',warmup:false}
      row.memory.idle.complete=row.memory.settled.complete=false
      delete row.scroll
      const marker={selector:'h1',rect:[0,0,190,48],text:'heading'}
      row.display.before.text=row.display.after.text=marker.text
      const frame={viewport,items:[],marker,documentScale:1}
      row.calibration={before:{...frame,tap:{rect:[0,1,180,48]}},after:structuredClone(frame)}
      row.calibrationScripts={before:'3'.repeat(64),after:'4'.repeat(64)}
      edit(row)
    })
    input.schedule.trials[0]=input.rows[0].trial
    input.schedule.calibration=true
    return input
  }
  const input=fixture()
  assert.deepEqual(verifyIOS(input),input.rows)
  input.schedule.calibration=false
  assert.throws(()=>verifyIOS(input))
  for(const edit of [
    row=>{delete row.calibrationScripts.after},
    row=>{row.calibration.after.marker.rect[0]=2},
    row=>{row.calibration.before.tap.rect[0]=2},
    row=>{row.calibration.before.documentScale=0}
  ]) assert.throws(()=>verifyIOS(fixture(edit)))
})

test('web markers require an exact current UIKit subtree with separate label evidence',t=>{
  const make=(host,change=()=>{})=>capture(t,row=>{
    Object.assign(row.trial,{host,source:'web',scene:'wordpress'})
    row.events=[{kind:'mount',generation:2,revision:4,time:ms(156)}]
    const field='#173224ff', link='#13432fff'
    function label(view,text,color,owner,frameDepth=0,marker=false) {
      return {view,text,color,owner,marker,frameDepth,rect:[10,18,32,16],
        pixelSHA256:'a'.repeat(64),ink:31,area:1000}
    }
    function region(rect,text,labels) {
      const element={tag:'aside',selector:'#region',id:'region',view:'3'}
      if(host==='domport')Object.assign(element,{generation:2,revision:4,layout:[...rect]})
      return {rect,text,color:field,scope:{host,element,labels}}
    }
    const before=row.display.before,after=row.display.after
    Object.assign(before,region(before.rect,'Walks Trail',[
      label('4','Walks',link,true),label('5','1.',field,false,0,true),
      label('6','Trail',field,true),label('7','Forecast',field,false,1),
    ]))
    Object.assign(after,region(after.rect,'1',[label('15','1',field,true)]))
    row.tapMarker={...region([4,2,172,46],'Go',[label('9','Go',field,true)]),
      pixelSHA256:'c'.repeat(64),ink:31}
    change(row,before.scope.labels)
  })
  for(const host of ['native','domport']) {
    const valid=make(host)
    assert.deepEqual(verifyIOS(valid),valid.rows)
    for(const edit of [
      (_,labels)=>{labels[3].owner=true},
      (_,labels)=>{labels[1].marker=false},
      (_,labels)=>{labels[2].view=labels[0].view},
      (_,labels)=>{labels[2].rect[1]=60},
      (_,labels)=>{labels[2].color='#000000ff'},
      (_,labels)=>{labels[2].text='Different text'},
      (_,labels)=>{labels[2].ink=0},
      (_,labels)=>{labels[3].ink=labels[3].area},
      (_,labels)=>{delete labels[0].pixelSHA256},
      row=>{delete row.tapMarker},
      row=>{row.tapMarker.scope.labels[0].ink=0},
      row=>{row.tapMarker.rect[0]+=1}
    ])assert.throws(()=>verifyIOS(make(host,edit)))
  }
  // A hydration commit may land while the first OS screenshot is in
  // flight. The first pixels must be retained but cannot close the window.
  const hydrated=(edit=()=>{})=>make('domport',row=>{
    const real=row.display.before
    Object.assign(real,{observationStartNs:row.clock.entry,deadlineNs:ms(500)})
    const marker=structuredClone(real)
    marker.scope.element.revision=3
    Object.assign(marker,{sampleStartNs:ms(139),latestNs:ms(160)})
    row.events.unshift({kind:'mount',generation:2,revision:3,time:ms(108)})
    row.discardedFrames=[{phase:'body',marker,supersededBy:4}]
    edit(row,marker)
  })
  const stable=hydrated()
  assert.deepEqual(verifyIOS(stable),stable.rows)
  for (const edit of [
    row=>{delete row.display.before},
    row=>{row.display.before=row.discardedFrames[0].marker},
    row=>{row.discardedFrames[0].supersededBy=3},
    row=>{row.display.before.deadlineNs=ms(700)},
    row=>{row.display.before.observationStartNs=ms(170)},
    (_,marker)=>{marker.scope.element.generation=3},
    (_,marker)=>{marker.latestNs=ms(199)},
    (_,marker)=>{delete marker.scope.labels[0].pixelSHA256},
    (row,marker)=>{marker.deadlineNs=row.display.before.deadlineNs=ms(170)}
  ])assert.throws(()=>verifyIOS(hydrated(edit)))
  for(const edit of [
    row=>{row.events.push({kind:'mount',generation:2,revision:5,time:ms(162)})},
    row=>{row.display.after.scope.element.generation=1},
    row=>{row.display.before.scope.element.layout[1]+=5},
  ])assert.throws(()=>verifyIOS(make('domport',edit)))
})
