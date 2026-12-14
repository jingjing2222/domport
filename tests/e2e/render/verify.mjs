import assert from 'node:assert/strict'
import { join } from 'node:path'
import { invocation, verifyRecorded } from './report.mjs'
import { androidImage, artifact, digest, fixtures, matrix, validateObservation, validateProof, validateRender } from '../../harness/evidence.mjs'
import { cases, fixture, input, json, layouts, point } from './files.mjs'
import { box, measure } from './pixels.mjs'
import { xcodeProof } from './xcode.mjs'

const blue = [0,0,255]
const red = [255,0,0]
const adapter = {ios:'uikit',android:'android-view'}
const names = ['render-first','render-update','reload-first']
const reads = ['render-read','input-read','reload-read']
const idle = ['initial-idle','render-idle','reload-idle']

function probe(read, meta) {
  const lines=read('probe.log').toString().trim().split(/\r?\n/)
  const arch=meta.abi==='x86_64'?'x86_64':'aarch64'
  assert.equal(lines.shift(),'start '+meta.platform+' '+arch)
  const packets = {}
  const records=[]
  for(const line of lines) {
    const packet=line.match(/^packet ([a-z0-9-]+) ((?:[a-f0-9]{2})+)$/)
    if(!packet) records.push(line)
    else {
      const [,key,hex]=packet
      assert.ok(!Object.hasOwn(packets,key))
      packets[key]=Buffer.from(hex,'hex')
      assert.equal(packets[key].toString('ascii',0,4),key.startsWith('language-')?'DPM3':key.startsWith('typography-')?'DPM2':'DPM1')
      assert.equal(packets[key].readBigUInt64LE(8),BigInt(point.surfaceId))
    }
  }
  assert.deepEqual(records,[
    'bridge standard first=300 after=200 reset=300 stale=-3 closed=-4',
    'bridge variant first=173 after=241 reset=173 stale=-3 closed=-4',
    'bridge typography-standard first=300 after=200 reset=300 stale=-3 closed=-4',
    'bridge typography-variant first=173 after=241 reset=173 stale=-3 closed=-4',
    'bridge language-standard first=300 after=200 reset=300 stale=-3 closed=-4',
    'bridge language-variant first=173 after=241 reset=173 stale=-3 closed=-4',
    'identity deliveries=1 dispose=1 abort=retained callback=closed',
    'pending last=211 discarded=2 retry=3 base=1',
    'movement retained=2 destroyed=3','complete'
  ])
  const renders=cases.flatMap(({name})=>layouts.map(([,g,r])=>name+'-'+g+'-'+r))
  assert.deepEqual(Object.keys(packets),[
    ...renders,...renders.map(key=>'typography-'+key),...renders.map(key=>'language-'+key),
    'removed','retry','insert','move','destroy'
  ])
  for(const [i,key] of ['standard-1-1','standard-1-2','removed'].entries()) {
    assert.deepEqual(packets[key],fixture('mount-'+(i+1)+'.bin'))
  }
  // These scripts have no text. All encoders must produce precisely the
  // same operations. Compare each negotiated header separately above.
  for(const prefix of ['typography-', 'language-']) {
    for(const key of renders) assert.deepEqual(packets[prefix+key].subarray(4),packets[key].subarray(4))
  }
  assert.equal(packets.retry.readBigUInt64LE(24),1n)
  assert.equal(packets.retry.readBigUInt64LE(32),3n)
  assert.equal(packets.retry.readFloatLE(58),211)
  for (const [key,tag] of [['insert',1],['move',4],['destroy',5]]) assert.equal(packets[key][40],tag)
  return packets
}

// Only normalize the surface ID allocated by the native adapter. Validate
// it against every event first. Revision, generation, opcodes, values and node
// IDs remain byte-for-byte comparable to a separate mobile process.
function canonical(bytes, surface, generation, revision) {
  assert.equal(bytes.toString('ascii',0,4),'DPM3')
  assert.equal(bytes.readBigUInt64LE(8),BigInt(surface))
  assert.equal(bytes.readBigUInt64LE(16),BigInt(generation))
  assert.equal(bytes.readBigUInt64LE(24),BigInt(revision-1))
  assert.equal(bytes.readBigUInt64LE(32),BigInt(revision))
  const result=Buffer.from(bytes)
  result.writeBigUInt64LE(BigInt(point.surfaceId),8)
  return result
}

const pixels = new Map()
function paint(bytes,rgb) {
  const key=digest(bytes)+'/'+rgb
  if(!pixels.has(key)) pixels.set(key,measure(bytes,rgb))
  return pixels.get(key)
}

function verifyCase(read,meta,packets,config) {
  const {name,filename,width,changed,rgb}=config
  const {platform,sha,stage,device,runner,osBuild}=meta
  const ios=platform==='ios'
  const key=name+'-'
  const asset=read(filename)
  assert.ok(asset.equals(input(name)),'Installed script mismatch')
  const bundleSha256=digest(asset)
  const installs=meta.installs.filter(row=>row.name===name)
  assert.equal(installs.length,1)
  const [install]=installs
  assert.equal(install.sha256,bundleSha256)
  assert.ok(install.clean===true && install.removed===true)
  if(ios) {
    assert.deepEqual(install.tests,[config.method+'()'])
    const symbols=read(key+'symbols.txt').toString().trim().split('\n')
    for(const fn of ['create','load','last_width_read','flush','flush_with_language','ack','click','close','release_buffer']) {
      assert.ok(symbols.includes('_dp_'+fn))
    }
  } else {
    assert.equal(install.installed,meta.apk)
    assert.match(meta.apk,/^[a-f0-9]{64}$/)
    const symbols=read('jni-symbols.txt').toString().trim().split('\n')
    for(const fn of ['create','load','width','flush','ack','click','close','release']) {
      assert.ok(symbols.includes('Java_dev_domport_SurfaceNative_'+fn))
    }
    assert.match(read(key+'launch.txt').toString(),/LaunchState: COLD/)
  }
  const rows=JSON.parse(read(key+'trace.json'))
  assert.equal(rows.length,18)
  const events=rows.filter(e=>!['ack','stale-input'].includes(e.type))
  assert.deepEqual(events.map(e=>e.type),[
    'execution-start','render-read','render-first','initial-idle',
    'render-tap','input-read','render-update','render-idle','reload-start',
    'reload-read','reload-first','reload-idle','closed','execution-complete'
  ])
  const start=events[0]
  const event=type=>rows.find(row=>row.type===type)
  assert.ok(start.osBuild.includes(osBuild))
  const identity={sha,platform,stage,device,osBuild:start.osBuild,runner,adapter:adapter[platform],bundleSha256}
  for(const [i,row] of rows.entries()) {
    validateObservation(row,identity)
    assert.equal(row.sequence,i+1)
    if(i) assert.ok(BigInt(row.monotonicNs)>BigInt(rows[i-1].monotonicNs))
    assert.equal(row.surfaceId,start.surfaceId)
    assert.equal(row.generation,row.sequence<event('reload-start').sequence?'1':'2')
    assert.equal(row.origin,ios?'https://fixture.invalid':'domport-fixture://local')
    if(ios) assert.equal(row.data.mainThread,true)
  }
  for(const action of [start,event('reload-start')]) {
    const {documentThread,uiThread}=action.data
    assert.ok(documentThread>0 && uiThread>0 && documentThread!==uiThread)
  }
  if(name==='standard') validateRender(rows)
  const acks=rows.filter(e=>e.type==='ack')
  assert.equal(acks.length,3)
  const ext=ios?'.txt':'.xml'
  const frames=[]
  for(const [i,[step,g,r]] of layouts.entries()) {
    const frame=event(names[i]), readback=event(reads[i]), after=event(idle[i])
    const w=i===1?changed:width
    const color=i===1?blue:rgb
    const data=frame.data, ack=acks[i]
    assert.equal(readback.elementId,String(point.viewId))
    assert.equal(frame.elementId,String(point.viewId))
    assert.equal(readback.data.synchronous,true)
    assert.equal(readback.data.width,w)
    assert.equal(Number(readback.data.readSequence??readback.data.read),r)
    assert.equal(Number(data.revision),r)
    assert.equal(data.batches,r)
    assert.equal(data.creations,r===1?1:0)
    assert.equal(data.totalCreations,1)
    assert.equal(data.children,1)
    assert.equal(data.attached,true)
    assert.equal(data.class,ios?'OverflowBox':'dev.domport.NativeBox')
    assert.ok(typeof data.nativeObject==='string'&&data.nativeObject.length)
    assert.equal(data.width,w)
    assert.equal(data.height,48)
    assert.ok(data.density>0)
    if(ios) assert.deepEqual(data.rgba,[...color,255])
    else assert.equal(data.argb,color[0]===255 ? -65536 : -16776961)
    const route=key+step
    const packet=read(route+'.bin')
    const packed=canonical(packet,frame.surfaceId,g,r)
    assert.deepEqual(packed,packets['language-'+name+'-'+g+'-'+r])
    assert.equal(ack.data.bytes,packet.length)
    assert.equal(ack.data.released,true)
    assert.equal(Number(ack.generation),g)
    assert.equal(Number(ack.data.revision),r)
    assert.ok(readback.sequence<ack.sequence && ack.sequence<after.sequence)
    assert.equal(after.data.batches,0)
    assert.equal(Number(after.data.revision),r)
    assert.ok(BigInt(after.data.frameNs)>0n && BigInt(after.data.frameNs)<=BigInt(after.monotonicNs))
    const hierarchy=box(read(route+ext).toString(),platform,data.density)
    const painted=paint(read(route+'.png'),color)
    assert.ok(hierarchy && painted,'Missing native panel or pixels')
    assert.deepEqual({...hierarchy,rgb:color},painted,'Pixels disagree with native hierarchy')
    assert.equal(painted.width,data.widthPx)
    assert.equal(painted.height,data.heightPx)
    assert.equal(painted.width,Math.round(w*data.density))
    assert.equal(painted.height,Math.round(48*data.density))
    frames.push({step,generation:g,revision:r,width:w,height:48,density:data.density,
      color,painted,nativeObject:data.nativeObject,transaction:digest(packed)})
  }
  const tap=event('render-tap')
  assert.equal(tap.elementId,String(point.viewId))
  assert.equal(tap.data.deliveries,1)
  assert.equal(tap.data.source,'native')
  assert.equal(Number(tap.data.target),point.viewId)
  assert.equal(Number(tap.data.revision),point.revision)
  for(const axis of ['x','y']) assert.ok(Math.abs(tap.data[axis]-point[axis])<=1/frames[0].density)
  assert.equal(frames[0].nativeObject,frames[1].nativeObject)
  assert.equal(event('render-update').data.sameObject,true)
  assert.notEqual(frames[0].nativeObject,frames[2].nativeObject)
  assert.equal(event('reload-first').data.sameObject,false)
  const stale=rows.filter(e=>e.type==='stale-input')
  assert.equal(stale.length,1)
  assert.equal(stale[0].data.status,-3)
  assert.equal(Number(stale[0].data.oldGeneration),1)
  assert.equal(stale[0].generation,'2')
  assert.ok(stale[0].sequence<event('closed').sequence)
  const closed=event('closed').data
  assert.equal(closed.status,0)
  assert.equal(closed.children,0)
  assert.equal(closed.detached,true)
  assert.equal(event('execution-complete').data.exit,0)
  assert.equal(box(read(key+'disposed'+ext).toString(),platform,frames[0].density),null)
  for(const color of [red,blue]) assert.equal(paint(read(key+'disposed.png'),color),null)
  return {name,identity,frames,events:rows,ext}
}

export function inspect(read,expected) {
  const meta=JSON.parse(read('observations.json'))
  const result=JSON.parse(read('result.json'))
  assert.equal(result.status,'PASS')
  assert.equal(result.sha,expected.sha)
  assert.equal(result.evidence,'observations.json')
  for(const field of ['sha','stage','platform']) assert.equal(meta[field],expected[field])
  assert.ok(Object.hasOwn(adapter,meta.platform))
  if (meta.platform==='android') {
    const pin=androidImage(meta)
    assert.equal(meta.device,pin.model)
    assert.equal(meta.smoke,pin.smoke===true)
  }
  assert.match(meta.runtime,/^[0-9a-f]{64}$/)
  assert.equal(meta.installs.length,2)
  assert.deepEqual(JSON.parse(fixture('input.json')),point)
  const packets=probe(read,meta)
  const runs=cases.map(config=>verifyCase(read,meta,packets,config))
  assert.notEqual(runs[0].identity.bundleSha256,runs[1].identity.bundleSha256)
  const xcode=meta.platform==='ios'?xcodeProof(read,meta,cases):[]
  return {meta,runs,xcode}
}

function negatives(read, expected) {
  const rejected=[]
  const invalid=(label,key,body)=>{
    assert.throws(()=>inspect(name=>name===key?body:read(name),expected),undefined,label+' was accepted')
    rejected.push(label)
  }
  const trace=(label,adjust)=>{
    const events=JSON.parse(read('standard-trace.json'))
    adjust(events, type=>events.find(e=>e.type===type))
    invalid(label,'standard-trace.json',Buffer.from(JSON.stringify(events)))
  }
  trace('mock runtime',(_,at)=>{at('execution-start').data.mock=true})
  trace('browser fallback',(_,at)=>{at('render-first').engine='webview'})
  trace('wrong native box',(_,at)=>{at('render-update').data.class=expected.platform==='ios'?'UIView':'android.view.View'})
  trace('recreation',(_,at)=>{at('render-update').data.nativeObject='replacement'})
  trace('duplicate tap',(_,at)=>{at('render-tap').data.deliveries=2})
  trace('bad ack',(_,at)=>{at('ack').data.released=false})
  trace('stale accepted',(_,at)=>{at('stale-input').data.status=0})
  trace('missing idle',rows=>rows.splice(9,1))
  trace('missing shutdown',rows=>rows.pop())
  invalid('changed input','render.js',read('variant.js'))
  if(expected.platform==='ios') {
    invalid('build without execution','standard.log',read('standard.build.log'))
    invalid('unrelated test result','variant.xcresult.tests.json',read('standard.xcresult.tests.json'))
  }
  invalid('missing probe','probe.log',Buffer.alloc(0))
  invalid('wrong transaction','standard-updated.bin',read('standard-first.bin'))
  for(const magic of ['DPM1','DPM2']) {
    const downgraded=Buffer.from(read('standard-first.bin'))
    downgraded.write(magic)
    invalid(magic+' packet on language surface','standard-first.bin',downgraded)
  }
  const corrupt=Buffer.from(read('standard-first.bin'))
  corrupt[40]^=1
  invalid('changed mount opcode','standard-first.bin',corrupt)
  invalid('wrong surface','standard-first.bin',Buffer.from(read('standard-first.bin')).fill(0,8,16))
  invalid('wrong pixels','variant-first.png',read('standard-first.png'))
  invalid('WebView tree','standard-first'+(expected.platform==='ios'?'.txt':'.xml'),Buffer.from('WKWebView'))
  invalid('late panel','standard-disposed.png',read('standard-first.png'))
  return rejected
}

const coverage = {
  'render.incremental-mount':['render-read','render-first','ack','initial-idle','render-update','stale-input'],
  'render.mounting-operations':['render-first','render-update','reload-first','closed'],
  'render.object-identity':['render-read','render-tap','input-read','render-update','closed'],
  'render.fixed-tap':['render-read','render-first','render-tap','input-read','render-update','render-idle'],
  'render.size-and-color':['render-first','render-update','reload-first'],
  'render.stale-input':['reload-start','reload-read','reload-first','stale-input','reload-idle','closed']
}
const summary=({name,identity,frames})=>({name,js:identity.bundleSha256,frames:frames.map(
  ({generation,revision,width,height,color,transaction})=>({generation,revision,width,height,color,transaction}))})

// Use the native artifacts to derive the entire report. On replay, verify
// the contents of every expected file before using its digest downstream.
function derive(out,expected,command,publish) {
  const read=file=>artifact(out,'native/'+file)
  const {runs,meta,xcode}=inspect(read,expected)
  const [standard,variant]=runs
  const rejected=negatives(read,expected)
  const ref=path=>({path,sha256:digest(artifact(out,path))})
  const native=file=>ref('native/'+file)
  const write=(file,data)=>{publish(file,data);return ref(file)}
  const captures=runs.map(({name,frames,ext,identity})=>({
    name,identity, trace:native(name+'-trace.json'), frames:frames.map(frame=>({
      ...frame, packet:native(name+'-'+frame.step+'.bin'), screenshot:native(name+'-'+frame.step+'.png'),
      hierarchy:native(name+'-'+frame.step+ext)
    })), disposed:[native(name+'-disposed.png'),native(name+'-disposed'+ext)]
  }))
  const evidence=write('observations.json',{...expected,runtime:meta.runtime,installs:meta.installs,
    probe:native('probe.log'),probeBuild:native('probe-build.log'),native:native('observations.json'),
    captures,xcode,rejected,common:runs.map(summary)})
  const criteria={}
  for(const {id} of matrix.criteria.filter(row=>row.check==='render')) {
    const select=run=>run.events.filter(event=>coverage[id].includes(event.type)).map(event=>event.sequence)
    const observations=select(standard)
    const details={id,sha:expected.sha,status:'PASS',observations,assertions:observations.length,
      evidence,transactions:native('probe.log'),variant:{input:native('variant.js'),
        trace:native('variant-trace.json'),observations:select(variant)}}
    criteria[id]=write(id+'.json',details)
  }
  const proof={...standard.identity,check:'render',smoke:meta.smoke===true,host:'runtime',engine:'domport',physical:false,
    executed:true,exit:0,failed:0,flaky:0,skipped:0,timedOut:0,fallback:false,command,
    log:ref('execution.log'),input:native('render.js'),trace:native('standard-trace.json'),
    screenshot:native('standard-updated.png'),hierarchy:native('standard-updated'+standard.ext),
    criteria,evidence}
  assert.equal(validateProof(out,proof,{...expected,check:'render'}),fixtures['render.js'])
  write('proof.json',proof)
  const result={sha:expected.sha,status:'PASS',evidence:'proof.json',negativeChecks:rejected.length}
  return {result,runs}
}

export function record(out,expected,command) {
  assert.equal(command,invocation(artifact(out,'execution.log'),expected))
  return derive(out,expected,command,(file,data)=>json(join(out,file),data)).result
}

export function replay(out,expected) {
  const command=invocation(artifact(out,'execution.log'),expected)
  const verify=(file,data)=>verifyRecorded(file,artifact(out,file),data)
  const {result,runs}=derive(out,expected,command,verify)
  verify('result.json',result)
  return runs
}

export function compare(ios,android,sha) {
  const results=[ios,android].map((out,i)=>{
    const data=JSON.parse(artifact(out,'result.json'))
    assert.deepEqual([data.status,data.evidence,data.sha],['PASS','proof.json',sha])
    const proof=JSON.parse(artifact(out,data.evidence))
    const platform=i?'android':'ios'
    const expected={sha,platform,stage:proof.stage}
    assert.equal(validateProof(out,proof,{...expected,check:'render'}),fixtures['render.js'])
    const runs=replay(out,expected)
    return {stage:proof.stage,platform,smoke:proof.smoke,proof:digest(artifact(out,data.evidence)),common:runs.map(summary),
      pixels:runs.map(run=>run.frames.map(frame=>frame.painted.width))}
  })
  assert.equal(results[0].stage,results[1].stage)
  assert.notEqual(results[0].proof,results[1].proof)
  assert.deepEqual(results[0].common,results[1].common)
  return {sha,status:'PASS',results}
}
