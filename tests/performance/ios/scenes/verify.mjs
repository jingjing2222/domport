import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { artifact, digest } from '../../../harness/evidence.mjs'
import { applicationId } from '../../../e2e/full/devices/identity.mjs'
import { attributeFootprints } from '../instruments.mjs'
import { verifyScope } from '../../scenes/scope.mjs'

const hash = /^[0-9a-f]{64}$/
const positive = n => Number.isFinite(n) && n>0
const close = (a,b) => Math.abs(a-b)<1e-4
function time(value) {
  assert(typeof value === 'string' && /^[1-9][0-9]{1,19}$/.test(value))
  return BigInt(value)
}

export function save(out,path,data) {
  const bytes = Buffer.from(JSON.stringify(data)+'\n')
  writeFileSync(join(out,path),bytes,{mode:0o600,flag:'wx'})
  return {path,sha256:digest(bytes)}
}

function read(out,path,ref) {
  const data = artifact(out,path)
  assert.deepEqual(ref,{path,sha256:digest(data)},'Original iOS observation changed')
  return JSON.parse(data)
}

export function viewportOf({bounds,insets,content,remainder,scale}) {
  assert(bounds.length===2 && bounds.every(positive) && positive(scale))
  assert(insets.length===4 && insets.every(i=>Number.isFinite(i)&&i>=0))
  const [l,t,r,b] = insets
  const w=bounds[0]-l-r,h=bounds[1]-t-b
  const width=Math.floor(w),height=Math.floor(h)
  assert(width>0 && height>0)
  assert.deepEqual(content,[l,t,width,height])
  assert(remainder.length===2 && close(remainder[0],w-width) && close(remainder[1],h-height))
  return {width,height,scale}
}

function checkDiscarded(row,viewport) {
  if(row.discardedFrames===undefined)return
  assert(row.trial.host==='domport'&&row.trial.source==='web')
  assert(Array.isArray(row.discardedFrames)&&row.discardedFrames.length)
  const windows={
    body:[row.display.before,row.events,row.clock.entry,row.clock.body],
    response:[row.display.after,row.events,row.clock.input,row.clock.response]
  }
  if(row.primed)windows.prime=[row.primed.display.marker,row.primed.events,row.primed.start,row.primed.body]
  let previous=0n
  for(const {phase,marker,supersededBy} of row.discardedFrames){
    assert(Object.hasOwn(windows,phase))
    const [final,events,start,end]=windows[phase]
    const old=verifyScope(marker,'domport',events,viewport).element
    const stable=verifyScope(final,'domport',events,viewport).element
    assert.equal(marker.observationStartNs,start)
    assert.equal(final.observationStartNs,start)
    assert.equal(marker.deadlineNs,final.deadlineNs)
    assert.equal(final.latestNs,end)
    assert(time(marker.sampleStartNs)>previous && time(marker.sampleStartNs)>=time(start))
    assert(time(marker.sampleStartNs)<time(marker.latestNs) && time(marker.latestNs)<time(final.sampleStartNs))
    assert(time(final.sampleStartNs)<time(end)&&time(end)<=time(final.deadlineNs))
    assert(positive(marker.samples)&&positive(marker.ink))
    assert.match(marker.pixelSHA256,hash)
    assert.match(marker.regionSHA256,hash)
    assert.equal(stable.generation,old.generation)
    assert.equal(stable.selector,old.selector)
    assert([old.revision,supersededBy,stable.revision].every(Number.isSafeInteger))
    assert(old.revision<supersededBy&&supersededBy<=stable.revision)
    assert(events.some(e=>e.kind==='mount'&&e.generation===old.generation&&
      e.revision===supersededBy&&time(e.time)<=time(final.sampleStartNs)))
    assert.equal(events.filter(e=>e.kind==='mount'&&time(e.time)<=time(end)).at(-1)?.revision,stable.revision)
    previous=time(marker.latestNs)
  }
}

function check(row,viewport) {
  checkDiscarded(row,viewport)
  const {observed,clock,display,contacts,trial,memory,timebase} = row
  assert.deepEqual(viewportOf(observed),viewport)
  assert.deepEqual(row.environment.viewport,[viewport.width,viewport.height])
  assert.equal(row.environment.scale,viewport.scale)
  assert.equal(display.method,'XCUIApplication.screenshot')
  assert.equal(display.quantized,true)
  assert.deepEqual(contacts.map(c=>c.phase),[0,3])
  const [down,up]=contacts
  for (const contact of contacts) {
    assert(time(contact.hardwareNs)<=time(contact.dispatchNs))
    assert(Math.abs(contact.x-row.tap.x)<=1 && Math.abs(contact.y-row.tap.y)<=1)
  }
  assert.equal(clock.input,up.hardwareNs)
  assert.equal(clock.inputDispatch,up.dispatchNs)
  assert(time(clock.body)<time(down.hardwareNs) && time(down.hardwareNs)<time(up.hardwareNs))
  assert(time(clock.inputDispatch)<time(clock.response))
  const start = time(timebase.startNs), end = time(timebase.endNs)
  assert(start>=time(clock.entry) && end>=start)
  for (const key of ['mediaNs','uptimeNs','displayNs']) {
    const t=time(timebase[key])
    assert(t<=end+1_000_000n && t>start-(key==='displayNs'?2_000_000_000n:1_000_000n))
  }
  for (const [key,from,to] of [['before','entry','body'],['after','input','response']]) {
    const item=display[key]
    assert.match(item.pixelSHA256,hash)
    assert.match(item.regionSHA256,hash)
    assert(item.ink>0 && item.samples>0 && item.rect.length===4 && item.rect.every(Number.isFinite))
    assert(time(clock[from])<=time(item.earliestNs) && time(item.earliestNs)<=time(item.sampleStartNs))
    assert(time(item.sampleStartNs)<time(item.latestNs))
    assert.equal(item.latestNs,clock[to])
    if (item.text==='') {
      assert(item.pixelBounds.length===4)
      assert(item.rect.every((n,i)=>Math.abs(n*viewport.scale-item.pixelBounds[i])<=1.1))
    }
  }
  assert.match(display.change.before,hash)
  assert.match(display.change.after,hash)
  const [x,y,w,h]=display.before.rect
  const [u,v,s,t]=display.after.rect
  const left=Math.min(x,u),top=Math.min(y,v)
  const union=[left,top,Math.max(x+w,u+s)-left,Math.max(y+h,v+t)-top]
  assert(display.change.rect?.length===4 && union.every((n,i)=>close(n,display.change.rect[i])))
  assert.equal(display.change.after,display.after.pixelSHA256)
  assert.equal(display.before.regionSHA256,display.before.pixelSHA256)
  if(union.every((n,i)=>close(n,display.after.rect[i])))assert.equal(display.change.after,display.after.regionSHA256)
  assert.notEqual(display.change.before,display.change.after)
  assert.equal(memory.metric,'phys_footprint')
  for (const sample of [memory.idle,memory.settled]) {
    assert.deepEqual(sample.children,[])
    assert.equal(sample.complete,trial.host!=='webview'&&sample.self!==null)
    assert.equal(sample.pid,memory.idle.pid)
  }
  assert(time(memory.idle.time) < time(clock.entry))
  assert(time(memory.settled.time)>=time(clock.settled) && time(memory.settled.time)<=time(clock.settledEnd))
  if(trial.scene==='flex-grid-images') {
    assert.equal(row.images?.length,9)
    for(const picture of row.images) {
      assert.deepEqual(picture.rect.slice(2),[64,32])
      assert.match(picture.pixelSHA256,hash)
    }
    assert.equal(new Set(row.images.map(image=>image.rect.join(','))).size,9)
  }
  if (trial.host==='webview') {
    for (const marker of [display.before,display.after]) {
      assert.equal(marker.deviceScale,viewport.scale)
      assert.equal(marker.documentScale,1)
      assert.deepEqual(marker.viewport,[viewport.width,viewport.height])
      assert(marker.visualViewport.every(positive))
      assert.deepEqual(marker.visualViewport.map(Math.round),marker.viewport)
    }
  }
  if (trial.source==='web' && trial.host!=='webview') {
    for (const [marker,when] of [[display.before,clock.body],[row.tapMarker,down.hardwareNs],[display.after,clock.response]]) {
      const scope=verifyScope(marker,trial.host,row.events,viewport)
      if (trial.host==='domport') {
        const mounted=row.events.filter(e=>e.kind==='mount' && time(e.time)<=time(when)).at(-1)
        assert(mounted && String(mounted.generation)===String(scope.element.generation)
          && String(mounted.revision)===String(scope.element.revision),'Stale UIKit scene receipt')
      }
      assert.match(marker.pixelSHA256,hash)
      assert(positive(marker.ink))
      for (const label of scope.labels) assert(Number.isSafeInteger(label.area)&&label.ink<label.area)
    }
    const [x,y,w,h]=row.tapMarker.rect
    assert(close(x+w/2,row.tap.x)&&close(y+h/2,row.tap.y))
  }
  const fonts = new Set(row.environment.fonts)
  const files = new Set()
  for (const face of row.environment.faces) {
    assert(fonts.has(face.sourceSHA256) && !files.has(face.sourceSHA256))
    assert.match(face.decodedSHA256,hash)
    files.add(face.sourceSHA256)
  }
  const used = new Set()
  for (const h of fonts) assert.match(h,hash)
  for (const run of row.environment.glyphs) {
    assert(run.count>0 && run.fonts.length && run.fonts.every(f=>fonts.has(f)))
    assert.match(run.glyphSHA256,hash)
    assert(positive(run.size) && typeof run.postScriptName==='string' && run.postScriptName.length)
    assert.equal(typeof run.italic,'boolean')
    if (run.weightAxis!==undefined) assert(Number.isFinite(run.weightAxis))
    for (const id of run.fonts) used.add(id)
  }
  assert.deepEqual(used,fonts,'Every font digest requires a measured glyph run')
  const webRuns=row.environment.webGlyphs
  assert(Array.isArray(webRuns) && (trial.host==='webview'||!webRuns.length))
  for (const sample of webRuns) {
    assert.match(sample.pixelSHA256,hash)
    assert.match(sample.fontSHA256,hash)
    assert(Number.isFinite(sample.fontWeight) && sample.fontWeight>=1 && sample.fontWeight<=1000)
    assert.equal(typeof sample.italic,'boolean')
    assert(positive(sample.width) && positive(sample.height) && Number.isFinite(sample.advance))
    assert(sample.candidates.length>0)
    const matches=new Set()
    for(const face of sample.candidates) {
      assert.equal(face.files.length,face.names.length)
      if (face.kerning !== undefined) assert(['auto','none'].includes(face.kerning))
      assert(face.names.every(s=>typeof s==='string' && s.length))
      for(const id of face.files)if(id!=='unavailable')assert.match(id,hash)
      if(face.pixelSHA256!==undefined)assert.match(face.pixelSHA256,hash)
      if(sample.ink===true && sample.loaded===true && face.files.length && !face.files.includes('unavailable')
          && Math.abs(sample.advance-face.advance)<=1/64 && face.pixelSHA256===sample.pixelSHA256) {
        matches.add([...new Set(face.files)].sort().join(','))
      }
    }
    assert.equal(sample.matched,matches.size===1)
    if(sample.matched)assert([...matches][0].split(',').every(key=>fonts.has(key)))
    else assert(row.unavailable.includes('WebKit glyph raster could not be bound to one native font file set'))
  }
  if (trial.scene==='scroll-200ms') {
    const {scroll}=row
    const duration=time(scroll.end)-time(scroll.start)
    assert(time(scroll.start)>time(clock.response) && duration>=200_000_000n)
    assert(time(scroll.touchNs)>time(clock.response) && time(scroll.touchNs)<=time(scroll.start)+5_000_000n)
    const proof=scroll.receipt
    if(trial.host==='domport') {
      assert.equal(proof.source,'dp_pointer')
      assert.equal(duration,time(proof.durationNs))
      assert(positive(proof.viewId) && positive(proof.sequence))
    } else if(trial.host==='webview') {
      assert.equal(proof.source,'performance.now')
      const {start,end,blockedMs}=proof.turn
      assert(blockedMs>=200 && end>start && end<=proof.sampleMs)
      assert(Math.abs(Number(duration)-(end-start)*1e6)<2)
      const a=time(proof.mappingStart),b=time(proof.mappingEnd)
      assert(a<=b)
      assert.equal(time(scroll.start),a+(b-a)/2n-BigInt(Math.floor((proof.sampleMs-start)*1e6)))
    } else {
      assert.equal(proof.source,'native-contact')
      assert.equal(proof.blocked,false)
      assert.equal(scroll.start,scroll.touchNs)
    }
    assert.equal(scroll.frames,scroll.samples.length)
    assert(scroll.samples.length>=2)
    assert(scroll.samples.every((frame,i)=>time(frame.time)>=time(scroll.start) && time(frame.time)<=time(scroll.end)
      && time(frame.callback)>=time(frame.time) && Number.isFinite(frame.offset) && (i===0 || time(frame.time)>time(scroll.samples[i-1].time))))
    assert.equal(scroll.offsetBefore,scroll.samples[0].offset)
    assert.equal(scroll.offsetAfter,scroll.samples.at(-1).offset)
    assert(scroll.offsetAfter>scroll.offsetBefore)
  }
}

export function verifyIOS({out,record,rows,schedule}) {
  const capture=read(out,'ios/sources.json',record.sources)
  const {metadata,original,instruments,viewport,cell}=capture
  const {binary,archive,count}=record
  assert.equal(capture.protocol,1)
  assert.match(binary,hash)
  assert.match(archive,hash)
  assert.deepEqual(viewport,schedule.viewport)
  assert.deepEqual(cell,schedule.cell)
  const {sha,stage,physical}=schedule
  assert.equal(schedule.platform,'ios')
  assert.deepEqual(metadata,{binary,archive,sha,stage,physical,appId:applicationId(metadata.appId)})
  assert.equal(original.length,count)
  assert.equal(count,rows.length)
  assert.equal(count,schedule.trials.length)
  let pid
  if (schedule.calibration) assert.equal(instruments,null)
  const native=schedule.trials.map((trial,i)=>{
    const row=read(out,'ios/row-'+trial.index+'.json',original[i])
    assert.deepEqual(row,rows[i],'Copied iOS scene sample was substituted')
    assert.deepEqual(row.trial,trial)
    assert.equal(row.sha,sha)
    if (!schedule.calibration) assert(!Object.hasOwn(row,'calibration') && !Object.hasOwn(row,'calibrationScripts'))
    if (row.status==='PASS') {
      if (schedule.calibration) {
        assert(trial.host==='webview' && trial.source==='web' && trial.cache==='cold-reset' && !trial.warmup)
        const frames = row.calibration
        const phases = trial.scene==='streaming' ? ['after','before','first'] : ['after','before']
        assert.deepEqual(Object.keys(frames).sort(),phases)
        assert.deepEqual(Object.keys(row.calibrationScripts).sort(),phases)
        for (const value of Object.values(row.calibrationScripts)) assert.match(value,hash)
        for (const frame of Object.values(frames)) {
          assert.deepEqual(frame.viewport,viewport)
          assert(Array.isArray(frame.items) && positive(frame.documentScale))
          assert(typeof frame.marker?.selector==='string')
        }
        for (const [frame,observed] of [[frames.first??frames.before,row.display.before],[frames.after,row.display.after]]) {
          assert.equal(frame.marker.text,observed.text)
          // The public geometry recipe rounds to a thousandth of a CSS pixel.
          assert.equal(frame.marker.rect.length,4)
          assert(frame.marker.rect.every((n,i)=>Math.abs(n-observed.rect[i])<=.000501))
        }
        const [left,top,width,height]=frames.before.tap.rect
        assert(Math.abs(left+width/2-row.tap.x)<=.000751 && Math.abs(top+height/2-row.tap.y)<=.000751)
      }
      check(row,viewport)
      pid??=row.memory.idle.pid
      assert.equal(row.memory.idle.pid,pid)
    } else {
      assert.equal(row.status,'FAIL')
      assert(typeof row.reason==='string' && row.reason.length)
    }
    return row
  })
  if (instruments===null) return native
  assert(physical && native.every(r=>r.status==='PASS'))
  return attributeFootprints({rows:native,metadata,source:read(out,'ios/instruments.json',instruments)})
}
