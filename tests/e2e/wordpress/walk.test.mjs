import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { journal } from './diagnostics.mjs'
import { exercise } from './walk.mjs'

// A completed document and its presentation event can precede the Android
// traversal which sizes an already attached child. Never reveal or tap the
// link to make the initial, unscrolled observation pass.
function probe(inspect) {
  const ops = []
  const device = {
    kind:'native',platform:'android',
    start:async()=>({kind:'native'}),
    command:async op=>{
      ops.push(op)
      if (op==='open' || op==='dispose') return
      assert.equal(op,'inspect')
      return {
        generation:1,revision:1,width:1080,height:1858,created:2,
        events:[{type:'present',generation:1}],
        page:{generation:1,revision:1,viewCount:3,complete:true,webViews:0,address:{path:'/'},
          policy:{realm:'Web',installed:false,grants:0,dispatched:0},
          nodes:{'#recent-walks a':{native:inspect()},'#take-step':{native:{attached:true},disabled:false}}}
      }
    }
  }
  return {device,ops,site:{url:'https://example.test/'}}
}

const sized = {attached:true,visible:true,x:42,y:528,w:996,h:68}
for (const scripting of [false,true]) {
  test('home waits for a visible native link before recording, scripting='+scripting,async()=>{
    const samples = [{...sized,visible:false},{...sized,w:0},{...sized,h:0},sized]
    const args = probe(()=>samples.shift())
    const captured = new Error('captured first home')
    const frames = []
    await assert.rejects(exercise({...args,scripting,record:frame=>{
      frames.push(frame)
      throw captured
    }}),error=>error===captured)
    assert.equal(frames.length,1)
    assert.equal(frames[0].label,'home')
    assert.deepEqual(frames[0].page.nodes['#recent-walks a'].native,sized)
    assert.deepEqual(args.ops,['open','inspect','inspect','inspect','inspect','dispose'])
  })
}

test('a permanently clipped link still fails the initial deadline without scrolling',async t=>{
  let now = 0
  t.mock.method(performance,'now',()=>now)
  const args = probe(()=>{
    now+=12_500
    return {...sized,visible:false}
  })
  await assert.rejects(exercise({...args,scripting:false,record:()=>assert.fail('recorded an invisible link')}),
    /Timed out on home .*#recent-walks a=true\/false\/42\/528\/996\/68/)
  assert.deepEqual(args.ops,['open','inspect','inspect','dispose'])
})

test('private diagnostics survive a failed pair without saving DOM or account data',async t=>{
  const out = mkdtempSync(join(tmpdir(),'domport-journal-'))
  t.after(()=>rmSync(out,{recursive:true,force:true}))
  const settings = {out,sha:'1'.repeat(40)}
  const args = probe(()=>sized)
  args.site.key='block-split'
  const trace = journal(settings,args.site,args.device,false)
  const path=join(out,'diagnostics','block-split','android-native','document.jsonl')
  const read=()=>readFileSync(path,'utf8').trim().split('\n').map(line=>JSON.parse(line))
  const secret='wordpress_logged_in_secret'
  const sample=trace.visit('live')
  const stop=new Error('interrupted')
  await assert.rejects(exercise({...args,scripting:false,inspect:reply=>sample('inspect',reply),
    record:frame=>{
      const node=frame.page.nodes['#recent-walks a']
      node.native={...node.native,text:secret,y:secret}
      node.text=secret
      frame.page.address.path=secret
      sample('home',frame)
      throw stop
    }}),error=>error===stop)
  assert.deepEqual(read().map(row=>row.event),['started','opening','inspect','home'])
  assert.deepEqual(read()[2].ridge,sized)
  assert.equal(read()[3].ridge.y,null)
  trace.visit('replay')
  const scope={responses:[],observation:{frames:[]}}
  trace.verify({live:scope,replay:scope})
  trace.finish(false)
  assert.deepEqual(read().at(-1),{event:'failed',phase:'verification'})
  assert(!readFileSync(path,'utf8').includes(secret))
  assert.equal(statSync(path).mode & 0o077,0)
  assert.throws(()=>journal(settings,args.site,args.device,false),{code:'EEXIST'})
})

test('failed replays retain private, correlated transport and local cache samples',t=>{
  const out = mkdtempSync(join(tmpdir(),'domport-traffic-'))
  t.after(()=>rmSync(out,{recursive:true,force:true}))
  const site = {key:'classic-blog'}
  const trace = journal({out,sha:'1'.repeat(40)},site,{kind:'native',platform:'android'},true)
  const path = join(out,'diagnostics',site.key,'android-native','scripts-traffic.json')
  const secret = 'private-cookie-and-url'
  const asset = '/wp-includes/'+secret+'.js'
  const scope = {
    responses:[{path:asset+'?'+secret,status:304,bytes:0,headers:secret,body:secret,
      session:{sent:[2,secret],rest:secret},capture:{route:4,source:2,request:8,variant:9,
        conditional:true,shareable:true,originSHA256:secret}}],
    observation:{frames:[{label:'logout',page:{
      realmGeneration:4,nodes:{text:secret},localResponses:[{path:asset,origin:secret,request:7}],
      traces:{resources:[{event:'Received',address:{path:asset},destination:'module',request:7,ticket:1},
        {event:secret,address:{path:'/other'},destination:secret,request:secret,ticket:2}]}
    }}]}
  }
  const replay=structuredClone(scope)
  replay.responses[0].reused=true
  replay.observation.frames[0].label=secret
  trace.verify({live:scope,replay})
  // This file must be available even if the subsequent verifier throws.
  const raw=readFileSync(path,'utf8')
  assert(!raw.includes(secret))
  assert.equal(statSync(path).mode & 0o077,0)
  const proof=JSON.parse(raw)
  const [response] = proof.live.responses
  assert.deepEqual(response.sent,[2,null])
  assert.equal(response.conditional,true)
  assert.equal(response.route,4)
  assert.equal(response.variant,9)
  const [frame]=proof.live.frames
  assert.equal(frame.label,'logout')
  assert.equal(frame.local[0].asset,response.asset)
  assert.equal(frame.resources[0].asset,response.asset)
  assert.equal(frame.resources[0].destination,'module')
  assert.notEqual(frame.resources[1].asset,response.asset)
  assert.equal(proof.replay.responses[0].asset,response.asset)
  assert.equal(proof.replay.responses[0].reused,true)
  assert.equal(proof.replay.frames[0].label,null)
  assert.throws(()=>trace.verify({live:scope,replay}),{code:'EEXIST'})
  trace.finish(false)
})
