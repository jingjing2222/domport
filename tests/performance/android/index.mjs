import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { appendFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { target } from '../../conformance/target.mjs'
import { canonical } from '../web/visual.mjs'
import { verifyScope } from '../scenes/scope.mjs'
import { build, digest } from './build.mjs'
import { withDevice, device, SceneNotStarted } from './control.mjs'

const root=fileURLToPath(new URL('../../../',import.meta.url))
const name='android-samples.jsonl'
const viewportFile='android-viewport.json'
const hash=/^[a-f0-9]{64}$/
const head=()=>execFileSync('git',['rev-parse','HEAD'],{cwd:root,encoding:'utf8'}).trim()
const line=record=>JSON.stringify(record)+'\n'

export function viewportOf(observed) {
  const {bounds,insets,scale}=observed
  assert(Array.isArray(bounds)&&bounds.length===2&&bounds.every(v=>Number.isInteger(v)&&v>0&&v<=8192))
  assert(Array.isArray(insets)&&insets.length===4&&insets.every(v=>Number.isInteger(v)&&v>=0))
  assert(Number.isFinite(scale)&&scale>=1&&scale<=8)
  const [l,t,r,b]=insets
  const width=Math.floor((bounds[0]-l-r)/scale),height=Math.floor((bounds[1]-t-b)/scale)
  assert(width>=200&&height>=200)
  // Android WebView rounds fractional density-independent bounds upward.
  // Round physical edges inward for all actors, leaving the remainder outside.
  const occupied=[Math.floor(width*scale),Math.floor(height*scale)]
  assert.deepEqual(observed.content,occupied)
  assert.deepEqual(observed.remainder,[bounds[0]-l-r-occupied[0],bounds[1]-t-b-occupied[1]])
  return {width,height,scale}
}

async function launch(opts,execute) {
  const {out,sha,stage,physical,assets,schedule}=opts
  const platform=opts.platform??'android'
  assert.equal(sha,head())
  const serial=device({platform,physical,stage})
  const appId='dev.domport.performance.r'+randomBytes(16).toString('hex')
  const nonce=randomBytes(32).toString('hex')
  const work=mkdtempSync(join(tmpdir(),'dp-scene-android-'))
  mkdirSync(out,{recursive:true})
  try {
    const {artifact,binary,archive}=await build({out,assets,work,schedule,sha,appId,nonce})
    if(!physical){
      // Prebuild while the dedicated emulator belongs to a different suite.
      // Inspection, forwarding and installation all wait for the same slot.
      await opts.beforeLaunch?.()
      assert.equal(target({platform,stage,serial}).arch,'aarch64')
    }
    assert.equal(head(),sha)
    const count=schedule?.trials.length??0
    await withDevice({physical,sha,serial,appId,nonce,artifact,count},session=>execute(session,{binary,archive}))
    assert.equal(head(),sha)
    return {binary,archive}
  } finally {
    // The APK contains an anonymous capture, ephemeral private TLS key,
    // and host nonce. Keep only its digest outside this private directory.
    rmSync(work,{recursive:true,force:true})
  }
}

export async function viewportAndroid(opts) {
  let result
  await launch({...opts,schedule:undefined},async (execute,{binary})=>{
    await execute(0,async (op,data)=>{
      assert.equal(op,'viewport')
      assert.equal(result,undefined)
      result=viewportOf(data)
      writeFileSync(join(opts.out,viewportFile),line({sha:opts.sha,stage:opts.stage,physical:opts.physical,binary,
        observed:data,viewport:result}),{flag:'wx',mode:0o600})
      return {retired:true}
    })
  })
  return result
}

export function controlGesture(bounds,rect,task) {
  const viewport=viewportOf(bounds)
  const [x,y,w,h]=rect
  assert.equal(rect.length,4)
  assert(rect.every(Number.isFinite)&&x>=0&&y>=0&&w>0&&h>0&&x+w<=viewport.width&&y+h<=viewport.height)
  const [left,top]=bounds.insets
  const point=(x,y)=>[left+Math.round(x*viewport.scale),top+Math.round(y*viewport.scale)]
  if(task==='tap')return ['tap',...point(x+w/2,y+h/2)]
  assert.equal(task,'scroll')
  return ['swipe',...point(x+w/2,y+h*.75),...point(x+w/2,y+h*.25),200]
}

export function validateSchedule({sha,stage,physical,viewport,schedule}) {
  assert.equal(schedule.protocol,1)
  assert.equal(schedule.sha,sha)
  assert.equal(schedule.stage,stage)
  assert.equal(schedule.platform,'android')
  assert.equal(schedule.physical,physical)
  assert.deepEqual(schedule.viewport,viewport)
  assert(schedule.trials?.length)
  if(Object.hasOwn(schedule,'calibration'))assert.equal(typeof schedule.calibration,'boolean')
  if(schedule.calibration){
    assert.equal(schedule.cell,0)
    assert.equal(new Set(schedule.trials.map(t=>t.key)).size,schedule.trials.length)
    schedule.trials.forEach((trial,index)=>{
      assert.deepEqual([trial.index,trial.host,trial.source,trial.warmup,trial.cache],
        [index,'webview','web',false,'cold-reset'])
    })
  }
  const ids=new Set()
  for(const t of schedule.trials){
    assert(Number.isSafeInteger(t.index)&&t.index>=0&&!ids.has(t.index))
    ids.add(t.index)
    assert(Number.isSafeInteger(t.cell)&&t.cell>=0)
    assert.equal(t.cell,schedule.cell)
    assert(['webview','domport','native'].includes(t.host))
    assert(['cold-reset','warm-primed'].includes(t.cache))
    assert([60,120].includes(t.hz))
    assert(['web','local'].includes(t.source))
    assert.match(t.payloadSHA256,hash)
  }
}

export async function runAndroid(opts) {
  const {out,sha,assets,schedule,viewport,onTrial}=opts
  validateSchedule(opts)
  const views=JSON.parse(readFileSync(join(assets,'views.json')))
  const templates=Object.fromEntries(schedule.trials.map(({key})=>[key,digest(canonical(views[key].view))]))
  assert.deepEqual(schedule.templates,templates,'Android reference view changed before packaging')
  const path=join(out,name)
  let count=0,failed=false
  const identity=await launch(opts,async (execute,{binary,archive})=>{
    writeFileSync(path,line({protocol:1,sha,binary,archive,platform:'android',physical:schedule.physical,
      stage:schedule.stage,cell:schedule.cell,viewport,templates,
      ...(schedule.calibration?{calibration:true}:{})}),{flag:'wx',mode:0o600})
    for(const trial of schedule.trials){
      const controls={},tapRect=views[trial.key].view.tap.rect
      let row
      try {
        await execute(count,async(op,data,io,pid)=>{
          assert.equal(op==='row'?data.trial.index:data.index,trial.index)
          if(op==='bounds'){
            assert(!controls.bounds)
            assert.deepEqual(viewportOf(data.observed),viewport)
            controls.bounds=data.observed
            return {}
          }
          assert(controls.bounds)
          if(op==='memory'){
            const {key}=data
            assert(['idle','settled'].includes(key)&&!controls[key])
            assert.equal(key==='settled',!!controls.idle)
            controls[key]=await io.memory(pid,trial.host,key,trial.cache==='warm-primed')
            return {measurement:controls[key]}
          }
          if(op==='tap'||op==='scroll'){
            assert(controls.idle&&!controls[op]&&(op==='tap'||trial.scene==='scroll-200ms'&&controls.tap))
            assert.equal(Object.hasOwn(data,'rect'),schedule.calibration===true)
            const rect=schedule.calibration?data.rect:op==='tap'?tapRect:views[trial.key].view.scroll.rect
            const gesture=controlGesture(controls.bounds,rect,op)
            controls[op]={rect,gesture}
            io.input(pid,gesture)
            return {}
          }
          assert.equal(op,'row')
          assert.deepEqual(data.trial,trial)
          assert.equal(data.sha,sha)
          assert(['PASS','FAIL'].includes(data.status))
          row=data
          return {retired:true}
        })
        assert(row)
      } catch(error) {
        if(error instanceof SceneNotStarted) {
          if(failed)throw new Error('Android scene failed before the interruption')
          throw error
        }
        // Never replace a failed launch, input, or display with a retry.
        // Keep a redacted reason and any already delivered OS measurements.
        row={...row,sha,trial,status:'FAIL',reason:'Incomplete Android capture ('+
          (error.code==='DOMPORT_UNAVAILABLE'?'device unavailable':'transport or identity error')+')'}
      }
      if(row.status!=='PASS')failed=true
      appendFileSync(path,line({row,controls}),{flush:true})
      count++
      await onTrial(row)
    }
  })
  return {...identity,count,sources:{path:name,sha256:digest(readFileSync(path))}}
}

// An app's reported refresh rate may differ from its display mode. Retain
// the original signals independently. The existing frameStats gate alone
// determines the stratum from all intervals and app-reported periods.
function checkCadence({clock,trial}) {
  const {hz,requestedMode,frames,arrivals,modes,modeMilliHz}=clock.cadence
  assert.equal(hz,trial.hz)
  assert(Number.isSafeInteger(requestedMode)&&requestedMode>=0)
  assert.equal(clock.periods.length,clock.expectedPeriods.length)
  for(const data of [frames,arrivals,modes,modeMilliHz]){
    assert(Array.isArray(data)&&data.length===clock.periods.length+1,'Unpaired Android callback')
  }
  let previous=0n,delivered=0n
  for(let index=0;index<frames.length;index++){
    assert.match(frames[index],/^[1-9]\d*$/)
    assert.match(arrivals[index],/^[1-9]\d*$/)
    const frame=BigInt(frames[index]),arrival=BigInt(arrivals[index])
    assert(arrival>=frame&&arrival>=delivered&&arrival<=BigInt(clock.settledEnd),'Invalid callback time')
    assert(Number.isSafeInteger(modes[index])&&modes[index]>0)
    assert(Number.isSafeInteger(modeMilliHz[index])&&modeMilliHz[index]>0)
    if(index>0){
      assert(frame>=previous)
      assert.equal((frame-previous).toString(),clock.periods[index-1],'Frame interval disagrees with trace')
    }
    previous=frame
    delivered=arrival
  }
}

function corroborate(row,controls,viewport) {
  assert.deepEqual(viewportOf(controls.bounds),viewport)
  assert.deepEqual(row.observed,controls.bounds)
  assert.deepEqual(row.environment.observed,controls.bounds)
  assert.deepEqual(row.environment.content,controls.bounds.content)
  for(const key of ['idle','settled']){
    const measurement=controls[key]
    assert.deepEqual(row.memory[key],measurement)
    if(!measurement.complete){
      assert.equal(measurement.complete,false)
      assert(row.unavailable.includes('Incomplete '+key+' child PSS'))
      continue
    }
    assert(measurement.attributed)
    assert.equal(measurement.boundBefore,measurement.boundAfter)
    assert.equal(measurement.boundBefore,measurement.children.length)
    assert.deepEqual(measurement.bindingsBefore,measurement.bindingsAfter)
    assert.equal(new Set(measurement.bindingsBefore).size,measurement.children.length)
    for(const label of measurement.bindingsBefore)assert.match(label,hash)
    assert([measurement.self,...measurement.children].every(n=>Number.isSafeInteger(n)&&n>0))
    if(row.trial.host==='webview'&&key==='settled')assert(measurement.children.length)
    if(row.trial.host!=='webview'||key==='idle'&&!row.primed)assert(!measurement.children.length)
  }
  assert.equal(row.memory.metric,'pss')
  assert.deepEqual(row.environment.viewport,[viewport.width,viewport.height])
  assert.equal(row.environment.scale,viewport.scale)
  if(row.trial.source==='web'&&row.trial.host!=='webview'){
    for(const key of ['before','control','after']){
      const sample=row.display[key]
      const scope=verifyScope(sample,row.trial.host,row.events,viewport)
      for(const label of scope.labels)assert(Number.isSafeInteger(label.area)&&label.ink<label.area)
      if(row.trial.host==='domport'){
        const latest=row.events.filter(e=>e.kind==='mount'&&BigInt(e.time)<=BigInt(sample.latestNs)).at(-1)
        assert(latest&&latest.generation===scope.element.generation&&latest.revision===scope.element.revision,
          'Stale Android scene receipt')
      }
    }
  }
  if(row.trial.source==='web'){
    const expected=controls.tap.rect, actual=row.display.control.rect
    assert(actual.length===4&&expected.length===4)
    assert(actual.every((value,i)=>Math.abs(value-expected[i])*viewport.scale<=1.5),
      'Measured control differs from the calibrated input area')
  }
  if(row.trial.host==='webview')for(const phase of ['before','control','after']){
    const sample=row.display[phase]
    assert.deepEqual(sample.viewport,row.environment.viewport,'WebView inner dimensions changed at '+phase)
    assert.equal(sample.scale,viewport.scale)
  }
  assert.equal(row.cleanProfile,true)
  assert.equal(row.trial.payloadSHA256,row.payloadSHA256)
  assert.deepEqual(row.contacts.map(item=>item.phase),['down','up'])
  for(const item of row.contacts){
    assert(BigInt(item.dispatchNs)>=BigInt(item.hardwareNs))
    assert(Math.abs(item.x-row.tap.x)<1&&Math.abs(item.y-row.tap.y)<1)
  }
  assert.equal(row.contacts[1].hardwareNs,row.clock.input)
  assert.equal(row.contacts[1].dispatchNs,row.clock.inputDispatch)
  assert(BigInt(row.clock.entry)<BigInt(row.clock.body)&&BigInt(row.clock.body)<BigInt(row.contacts[0].hardwareNs))
  assert(BigInt(row.clock.inputDispatch)<BigInt(row.clock.response))
  assert(BigInt(row.clock.settled)>=BigInt(row.clock.body)+5_000_000_000n)
  assert(BigInt(row.clock.settledEnd)>=BigInt(row.clock.settled))
  checkCadence(row)
  assert.equal(row.counters.vsyncs,row.clock.periods.filter(p=>BigInt(p)>0n).length)
  assert.equal(row.counters.presentedFrames,row.windowFrames.length)
  let previous=0n
  for(const frame of row.windowFrames){
    const time=BigInt(frame.vsyncNs)
    assert.match(frame.adjustedNs,/^[1-9]\d*$/)
    assert(BigInt(frame.adjustedNs)<=BigInt(row.clock.settledEnd))
    assert(previous<=time&&time<=BigInt(row.clock.settledEnd))
    assert(BigInt(frame.durationNs)>0n&&BigInt(frame.swapNs)>=0n)
    assert(BigInt(frame.layoutNs)>=0n&&BigInt(frame.drawNs)>=0n)
    assert(Number.isInteger(frame.dropped)&&frame.dropped>=0)
    previous=time
  }
  if(!row.windowFrames.length||row.windowFrames.some(f=>f.dropped))
    assert(row.unavailable.includes('Missing completed window frames'))
  for(const event of row.trial.scene==='scroll-200ms'?['tap','scroll']:['tap']){
    const {gesture,rect}=controls[event]
    assert.deepEqual(gesture,controlGesture(controls.bounds,rect,event))
    if(event==='tap'){
      const [l,t]=controls.bounds.insets
      assert(Math.abs(row.tap.x-(gesture[1]-l)/viewport.scale)<1 &&
        Math.abs(row.tap.y-(gesture[2]-t)/viewport.scale)<1,'Input did not reach the target')
    }
  }
  assert.equal(row.display.method,'PixelCopy.window')
  const {before,after}=row.display.change
  for(const digest of [before,after,row.display.before.pixelSHA256,row.display.after.pixelSHA256])assert.match(digest,hash)
  assert.notEqual(before,after)
  assert.equal(row.display.after.pixelSHA256,after)
  for(const field of ['before','after']){
    const marker=row.display[field]
    assert(marker.ink>0&&marker.samples>0)
    assert.equal(typeof marker.text,'string')
    assert(marker.rect.length===4&&marker.rect.every(Number.isFinite))
    assert(BigInt(row.clock[field==='before'?'entry':'input'])<=BigInt(marker.earliestNs))
    assert(BigInt(marker.earliestNs)<=BigInt(marker.sampleStartNs)&&BigInt(marker.sampleStartNs)<BigInt(marker.latestNs))
    assert.equal(marker.latestNs,row.clock[field==='before'?'body':'response'])
    if(marker.text===''){
      const [x,y,w,h]=marker.rect.map(v=>v*viewport.scale)
      for(const [i,v] of [x,y,w,h].entries())assert(Math.abs(v-marker.pixelBounds[i])<=1.5)
    }
  }
  if(row.trial.scene==='flex-grid-images')for(const field of ['control','after']){
    const images=row.display[field].imagePixels
    assert.equal(images.length,9)
    for(const image of images)assert.match(image.pixelSHA256,hash)
    assert.equal(new Set(images.map(image=>image.rect.slice(0,2).join('/'))).size,9)
  }
  if(row.trial.scene==='geometry-read-loop'&&row.trial.host==='native')assert(row.counters.geometryReads>=1024)
  const fonts=new Set(row.environment.fonts)
  const decoded=new Map(),observedFonts=new Set()
  if(row.trial.source==='web'||row.trial.scene==='hangul-paragraph')assert(fonts.size>0&&row.environment.glyphs.length)
  for(const font of fonts)assert.match(font,hash)
  for(const face of row.environment.faces){
    assert.match(face.sourceSHA256,hash)
    assert.match(face.decodedSHA256,hash)
    assert(!decoded.has(face.sourceSHA256)||decoded.get(face.sourceSHA256)===face.decodedSHA256)
    decoded.set(face.sourceSHA256,face.decodedSHA256)
  }
  const validWeight=value=>Number.isInteger(value)&&value>=1&&value<=1000
  let unmatched=false,rangeMismatch=false
  for(const run of row.environment.glyphs){
    assert(Number.isSafeInteger(run.count)&&run.count>0&&run.fonts.length&&run.fonts.every(f=>fonts.has(f)))
    assert.equal(run.source,row.trial.host==='webview'?'webview-css-and-os-shape':'android-text-paint')
    assert(validWeight(run.weight)&&typeof run.italic==='boolean')
    assert(typeof run.fakeBold==='boolean'&&Number.isFinite(run.skewX))
    assert(typeof run.variationSettings==='string'&&Number.isFinite(run.advance))
    assert(Number.isFinite(run.fontSize)&&run.fontSize>0)
    const instances=new Set()
    assert(run.instances.length<=run.count)
    for(const face of run.instances){
      const file=face.sourceSHA256
      assert.match(file,hash)
      assert.equal(face.decodedSHA256,decoded.get(file)??file)
      assert(Number.isSafeInteger(face.ttcIndex)&&face.ttcIndex>=0)
      assert(validWeight(face.weight)&&[0,1].includes(face.slant))
      const axes=new Set()
      for(const {tag,value} of face.axes){
        assert.match(tag,/^[ -~]{4}$/)
        assert(!axes.has(tag)&&Number.isFinite(value))
        axes.add(tag)
      }
      instances.add(file)
      observedFonts.add(file)
    }
    assert.deepEqual(run.fonts,[...instances].sort())
    if(run.source==='webview-css-and-os-shape'){
      assert.equal(run.faceAvailable,true)
      assert(validWeight(run.cssWeight)&&typeof run.cssItalic==='boolean')
      assert(Number.isFinite(run.browserAdvance)&&Number.isFinite(run.advance))
      const {dom}=run
      assert.equal(typeof dom.language,'string')
      assert.equal(Intl.getCanonicalLocales(dom.language)[0],dom.language)
      assert(['ltr','rtl'].includes(dom.direction)&&['ltr','rtl'].includes(run.direction))
      assert(['auto','normal','none'].includes(run.kerning))
      assert.match(dom.textSHA256,hash)
      assert(Number.isFinite(dom.width)&&dom.width>0)
      assert(Number.isSafeInteger(dom.fragments)&&dom.fragments>=1)
      assert([null,'fragments','vertical','case','spacing','features','whitespace','transform'].includes(dom.exclusion))
      assert.equal(dom.exclusion==='fragments',dom.fragments!==1)
      for(const key of ['measureLanguage','canvasLanguage','paintLanguage']){
        assert.equal(typeof run[key],'string')
        assert(run[key].trim().length>0)
      }
      // A one-line measurement can disprove a detached mask even if its
      // file replay agrees exactly. Keep excluded ranges as diagnostics.
      rangeMismatch||=dom.language!==run.measureLanguage||dom.language!==run.canvasLanguage||
        dom.language!==run.paintLanguage||dom.direction!==run.direction||
        (dom.exclusion===null&&(dom.textSHA256!==run.textSHA256||Math.abs(dom.width-run.browserAdvance)>1/64))
      const mask=run.raster
      assert(mask&&typeof mask.ink==='boolean')
      assert.match(mask.pixelSHA256,hash)
      assert(Number.isFinite(mask.size)&&mask.size>0)
      assert.equal(mask.scale,viewport.scale)
      assert(Number.isFinite(mask.advance)&&mask.advance>=0)
      assert.equal(run.browserAdvance,mask.advance/mask.scale)
      assert(Math.abs(mask.size-run.fontSize*mask.scale)<=0.0001)
      assert(Number.isInteger(mask.width)&&mask.width>=1&&mask.width<=4096)
      assert(Number.isInteger(mask.height)&&mask.height>=1&&mask.height<=512)
      assert(Number.isInteger(mask.baseline)&&mask.baseline>0&&mask.baseline<mask.height)
      assert.equal(mask.width,Math.ceil(mask.advance+2*mask.size+4))
      assert.equal(mask.height,Math.ceil(4*mask.size+4))
      assert.equal(mask.baseline,Math.ceil(2*mask.size))
      assert(mask.candidates.length>=2&&mask.candidates.length<=32)
      const matches=new Set(),modes=new Set()
      for(const candidate of mask.candidates){
        assert.match(candidate.pixelSHA256,hash)
        assert.deepEqual(candidate.files,[...new Set(candidate.files)].sort())
        for(const file of candidate.files)assert.match(file,hash)
        assert(Number.isFinite(candidate.advance)&&candidate.advance>=0&&[0,1].includes(candidate.hinting))
        assert.equal(typeof candidate.variation,'boolean')
        assert.equal(typeof candidate.linear,'boolean')
        modes.add(candidate.hinting)
        if(mask.ink&&run.faceAvailable&&candidate.files.length&&
          Math.abs(mask.advance-candidate.advance)<=1/64&&candidate.pixelSHA256===mask.pixelSHA256)
          matches.add(candidate.files.join(','))
      }
      assert.equal(modes.size,2)
      assert.equal(mask.matched,matches.size===1&&matches.has(run.fonts.join(',')))
      // A second, isolated renderer may reproduce the original mask using
      // the exact measured files even when platform Canvas hinting differs.
      // Recompute that evidence independently from the native comparison.
      const binding=mask.binding
      if(mask.bindingFailure!==undefined){
        assert.equal(binding,undefined)
        assert.equal(mask.matched,false)
        assert(['navigation','timeout','receipt','sample','request','bytes','buffer','digest','sfnt',
          'descriptors','font','render'].includes(mask.bindingFailure))
      }
      if(binding!==undefined){
        assert.equal(mask.matched,false)
        for(const item of [binding.pixelSHA256,binding.textSHA256])assert.match(item,hash)
        assert(Number.isFinite(binding.advance)&&binding.advance>=0)
        assert(Number.isFinite(binding.size)&&binding.size>0)
        assert(typeof binding.language==='string'&&binding.language.trim().length>0)
        assert(['ltr','rtl'].includes(binding.direction))
        assert(['auto','normal','none'].includes(binding.kerning))
        assert(validWeight(binding.weight)&&typeof binding.italic==='boolean')
        const faces=new Set(run.instances.map(i=>i.decodedSHA256+'/'+i.ttcIndex))
        const challenged=new Set()
        const local=new Set()
        for(const f of binding.files){
          for(const item of [f.decodedSHA256,f.sfntSHA256,f.resizedSHA256])assert.match(item,hash)
          assert(Number.isSafeInteger(f.ttcIndex)&&f.ttcIndex>=0)
          const key=f.decodedSHA256+'/'+f.ttcIndex
          assert(faces.has(key)&&!challenged.has(key))
          challenged.add(key)
          assert(!(f.local&&f.denied))
          const instance=run.instances.find(i=>i.decodedSHA256===f.decodedSHA256&&i.ttcIndex===f.ttcIndex)
          const variable=instance.axes.some(a=>a.tag==='wght')
          assert.equal(f.range,decoded.has(instance.sourceSHA256)||variable?'1 1000':String(instance.weight))
          if(f.local||f.denied){
            assert(instance.sourceSHA256===instance.decodedSHA256&&!decoded.has(instance.sourceSHA256))
            assert.equal(instance.systemPostScript,f.local?.name??f.denied)
            assert.match(f.local?.name??f.denied,/^[a-zA-Z0-9_.+-]{1,63}$/)
            for(const axis of instance.axes){
              if(axis.tag==='wght')assert.equal(axis.value,run.cssWeight)
              if(axis.tag==='ital')assert.equal(axis.value,Number(run.cssItalic))
            }
          }
          if(f.local){
            assert.equal(f.local.loaded,true)
            assert.equal(f.local.missingRejected,true)
            assert.equal(f.local.uniqueFaces,1)
            assert(!local.has(f.local.name))
            local.add(f.local.name)
          }
        }
        if(local.size){
          assert.match(binding.byteReplay.pixelSHA256,hash)
          assert(Number.isFinite(binding.byteReplay.advance)&&binding.byteReplay.advance>=0)
        }else assert.equal(binding.byteReplay,undefined)
        assert.deepEqual(challenged,faces)
        const exact=mask.ink&&run.faceAvailable&&binding.textSHA256===run.textSHA256&&
          binding.language===run.canvasLanguage&&binding.direction===run.direction&&binding.kerning===run.kerning&&
          binding.pixelSHA256===mask.pixelSHA256&&binding.files.every(f=>f.resizedSHA256!==mask.pixelSHA256)&&
          binding.weight===run.cssWeight&&binding.weight===run.weight&&
          binding.italic===run.cssItalic&&binding.italic===run.italic&&
          Math.abs(binding.size-mask.size)<=0.0001&&Math.abs(binding.size-run.fontSize*mask.scale)<=0.0001&&
          Math.abs(binding.advance-mask.advance)<=1/64
        assert.equal(binding.matched,exact)
      }
      unmatched||=!(mask.matched||binding?.matched)
    }else{
      assert.equal(run.raster,undefined)
    }
    assert.match(run.glyphSHA256,hash)
    assert.match(run.textSHA256,hash)
  }
  assert.deepEqual(row.environment.fonts,[...observedFonts].sort())
  assert.equal(row.unavailable.includes('WebView text observation differs from the document range'),rangeMismatch)
  assert.equal(row.unavailable.includes('WebView glyph raster could not be bound to one native font file set'),unmatched)
  if(row.trial.scene==='scroll-200ms'){
    const {scroll}=row
    const a=BigInt(scroll.start),b=BigInt(scroll.end)
    assert(a>BigInt(row.clock.response)&&b-a>=200_000_000n)
    assert.equal(scroll.frames,scroll.samples.length)
    assert(scroll.frames>=2&&scroll.offsetAfter>scroll.offsetBefore)
    const hashes=new Set()
    for(const sample of scroll.samples){
      assert.match(sample.pixelSHA256,hash)
      hashes.add(sample.pixelSHA256)
      assert(BigInt(sample.sampleStartNs)>=a&&BigInt(sample.sampleStartNs)<BigInt(sample.time)&&BigInt(sample.time)<=b)
    }
    assert(hashes.size>=2)
    const proof=scroll.receipt
    assert(BigInt(scroll.touchNs)>BigInt(row.clock.response)&&BigInt(scroll.releaseNs)>BigInt(scroll.touchNs))
    if(row.trial.host==='domport'){
      assert.equal(proof.source,'dp_pointer')
      assert.equal(BigInt(proof.durationNs),b-a)
      assert(a>=BigInt(scroll.touchNs)&&a<BigInt(scroll.releaseNs))
      assert(scroll.observations.some(e=>e.phase==='drag'&&BigInt(e.at)>=a&&BigInt(e.at)<b&&e.offset>scroll.offsetBefore))
    }else if(row.trial.host==='webview'){
      const {mappingStart,mappingEnd,sampleMs,turn}=proof
      assert.equal(proof.source,'performance.now')
      assert(turn.blockedMs>=200&&sampleMs>=turn.end&&turn.end>turn.start&&sampleMs-turn.start<5000)
      const low=BigInt(mappingStart),high=BigInt(mappingEnd)
      assert(low<high)
      const midpoint=low+(high-low)/2n
      const mapped=ms=>midpoint-BigInt(Math.trunc((sampleMs-ms)*1e6))
      assert.equal(a,mapped(turn.start))
      assert.equal(b,mapped(turn.end))
    }else{
      assert.equal(proof.source,'native-contact')
      assert.equal(proof.blocked,false)
      assert.equal(a,BigInt(scroll.touchNs))
    }
  }
}

export function verifyAndroid({out,record,rows,schedule}) {
  assert.equal(record.sources.path,name)
  const raw=resolve(out,name)
  assert(lstatSync(raw).isFile())
  const source=readFileSync(raw)
  assert.equal(digest(source),record.sources.sha256)
  assert.equal(source.at(-1),10)
  const [header,...samples]=source.toString('utf8').slice(0,-1).split('\n').map(s=>JSON.parse(s))
  assert.match(record.archive,hash)
  assert.match(record.binary,hash)
  const templates=record.templates??schedule.templates
  if(schedule.physical||schedule.calibration)assert(templates)
  if(schedule.calibration)validateSchedule({sha:schedule.sha,stage:schedule.stage,physical:schedule.physical,
    viewport:schedule.viewport,schedule})
  if(templates){
    assert.deepEqual(Object.keys(templates).sort(),[...new Set(schedule.trials.map(t=>t.key))].sort())
    for(const id of Object.values(templates))assert.match(id,hash)
    if(schedule.templates)assert.deepEqual(schedule.templates,templates)
  }
  assert.deepEqual(header,{protocol:1,sha:schedule.sha,binary:record.binary,archive:record.archive,
    platform:'android',physical:schedule.physical,stage:schedule.stage,cell:schedule.cell,viewport:schedule.viewport,
    ...(templates?{templates}:{}),...(schedule.calibration?{calibration:true}:{})})
  assert.equal(samples.length,rows.length)
  assert.equal(samples.length,schedule.trials.length)
  assert.equal(samples.length,record.count)
  return samples.map(({row,controls},i)=>{
    assert.deepEqual(row,rows[i])
    assert.deepEqual(row.trial,schedule.trials[i])
    assert.equal(row.sha,schedule.sha)
    if(!schedule.calibration){
      assert(!Object.hasOwn(row,'calibration')&&!Object.hasOwn(row,'calibrationScripts'))
    }
    if(row.status==='PASS'){
      if(schedule.calibration){
        const phases=row.trial.scene==='streaming'?['after','before','first']:['after','before']
        assert.deepEqual(Object.keys(row.calibration).sort(),phases)
        assert.deepEqual(Object.keys(row.calibrationScripts).sort(),phases)
        for(const phase of phases)assert.match(row.calibrationScripts[phase],hash)
        assert.deepEqual(controls.tap.rect,row.calibration.before.tap.rect)
      }
      corroborate(row,controls,schedule.viewport)
    }
    else assert(row.status==='FAIL'&&row.reason)
    return row
  })
}
