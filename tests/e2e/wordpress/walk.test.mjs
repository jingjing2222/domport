import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Agent, createServer, request } from 'node:https'
import { certificates } from '../../sites/wordpress/gateway.mjs'
import { once } from 'node:events'
import { journal,recordFailure } from './diagnostics.mjs'
import { checkedOutput } from '../../harness/wordpress.mjs'
import { exercise,permissions } from './walk.mjs'
import { open } from '../remote/surface.mjs'
import { verifyDocumentAssets, verifyResponse, verifyExchanges } from './verify.mjs'

const stylesSite={origin:'https://site.test',coreURL:'https://site.test/wp/',key:'block-split'}
const common=['wp-content/mu-plugins/field-notes/notes.css',
  'wp-content/themes/twentytwentyfive/assets/fonts/fira-code/FiraCode-VariableFont_wght.woff2']
const block=[...common,'wp-includes/blocks/navigation/style.min.css',
  'wp-content/themes/twentytwentyfive/style.css',
  'wp-content/themes/twentytwentyfive/assets/fonts/manrope/Manrope-VariableFont_wght.woff2']
const classic=[...common,'wp-includes/css/dist/block-library/style.min.css',
  'wp-content/themes/twentytwentyone/style.css',
  'wp-content/themes/twentytwentyone/assets/css/custom-color-overrides.css',
  'wp-content/themes/twentytwentyone/assets/css/print.css']
const loginStyles=['wp-admin/load-styles.php']

function assetFrame(label,generation,paths=block) {
  const origin='https://site.test'
  const resources=[]
  // Interleave tickets like the native loader. No assumption about
  // completion order between different style sheets is permitted.
  for (const event of ['Discovered','Requested','Received','Applied']) {
    const files=event==='Received'?[...paths].reverse():paths
    for (const file of files) {
      const ticket=paths.indexOf(file)+1
      resources.push({event,generation,ticket,sequence:resources.length+1,
        destination:file.endsWith('.woff2')?'font':'style',
        address:{origin,path:'/wp/'+file,fragment:'',query:file.endsWith('.woff2')?[]:
          file.endsWith('.php')?['c','dir','load[chunk_0]','ver']:['ver']},
        request:event==='Discovered'?null:20+ticket,...(event==='Received'?{status:200}:{})})
    }
  }
  return {label,page:{address:{origin},realmGeneration:generation,traces:{resources}}}
}

test('document-wide order and request identity survive interleaved resource events',()=>{
  const original=[assetFrame('home',1),assetFrame('post',2)]
  const rows=original[1].page.traces.resources
  // Coalescing a second link to the same asset is valid. Other resources
  // may take sequence numbers in between. Request ids are document-local.
  for(const row of rows)row.sequence*=2
  const repeated=structuredClone(rows.filter(r=>r.ticket===1))
  for(const row of repeated)rows.push({...row,ticket:99,sequence:rows.at(-1).sequence+2})
  rows.push({ticket:100,generation:2,destination:'image',sequence:rows.at(-1).sequence+1,event:'Failed'})
  verifyDocumentAssets(original,stylesSite)
  for(const [mutate,reason]of [
    [r=>{[r[0],r[1]]=[r[1],r[0]]},/resource order/],
    [r=>{r[1].sequence=r[0].sequence},/resource order/],
    [r=>{for(const v of r)if(v.ticket===3&&v.request!==null)v.request=21},/request identity/],
    [r=>{r.at(-1).ticket=1},/Incomplete style/],
    [r=>{r.find(v=>v.event==='Applied').failure='network-or-tls'},/Contradictory/],
    [r=>{r.find(v=>v.event==='Received').failure=''},/Contradictory/],
    [r=>{r.find(v=>v.event==='Requested').status=503},/Contradictory/],
    [r=>{r.find(v=>v.event==='Applied').status=200},/Contradictory/],
  ]) {
    const copy=structuredClone(original)
    mutate(copy[1].page.traces.resources)
    assert.throws(()=>verifyDocumentAssets(copy,stylesSite),reason)
  }
  verifyDocumentAssets(original,stylesSite)
})

test('pinned theme and login requests retain the projected query names and fragment',()=>{
  const entry=assetFrame('home',1),login=assetFrame('first-login',2,loginStyles)
  const original=[entry,login],privateData='unrecorded-private-detail'
  verifyDocumentAssets(original,stylesSite)
  for(const [index,id,patch]of [
    [0,1,{query:[]}],[0,2,{query:['ver']}],[0,3,{fragment:'other'}],
    [1,1,{query:['ver']}],[1,1,{query:['c','dir',privateData,'ver']}],
    [1,1,{query:['c','dir','ver','load[chunk_0]']}],
    [1,1,{query:['c','dir','load[chunk_0]']}],
    [1,1,{query:['c','dir','load[chunk_0]','ver','ver']}],
  ]) {
    const copy=structuredClone(original)
    for(const row of copy[index].page.traces.resources)
      if(row.ticket===id)Object.assign(row.address,patch)
    assert.throws(()=>verifyDocumentAssets(copy,stylesSite),
      error=>error.code==='ERR_ASSERTION' && /required asset URL/.test(error.message) &&
        !error.message.includes(privateData))
  }
  verifyDocumentAssets(original,stylesSite)
})

test('navigation requires applied styles and fonts on every new document',()=>{
  const walk=[assetFrame('home',1),{label:'back-home',page:{}},assetFrame('post',3),
    assetFrame('search',4),assetFrame('post-redirect',5),assetFrame('first-login',6,loginStyles),
    assetFrame('first-subscriber',7),assetFrame('logout',8),assetFrame('second-login',9,loginStyles),
    assetFrame('second-subscriber',10),assetFrame('reload',11)]
  verifyDocumentAssets(walk,stylesSite)
  for (const frame of walk.filter(f=>f.label!=='back-home')) {
    const other=structuredClone(walk)
    delete other[walk.indexOf(frame)].page.traces
    assert.throws(()=>verifyDocumentAssets(other,stylesSite),/Missing document resources/)
  }
  for (const [files,key] of [[block,'block-split'],[classic,'classic-split']]) {
    const site={...stylesSite,key}
    verifyDocumentAssets([assetFrame('home',1,files)],site)
    for (const missing of files) {
      // A symmetric omission on both pages must not define a new baseline.
      const fewer=files.filter(file=>file!==missing)
      const pair=[assetFrame('home',1,fewer),assetFrame('logout',6,fewer)]
      assert.throws(()=>verifyDocumentAssets(pair,site),/Missing required/)
    }
  }
  for (const label of ['first-login','second-login']) {
    assert.throws(()=>verifyDocumentAssets([assetFrame(label,3,[])],stylesSite),/Missing required/)
  }
})

test('a failed navigation resource cannot appear applied on the wrong request or realm',()=>{
  const frames=[assetFrame('home',1),assetFrame('logout',6)]
  const secret='private-query-and-message'
  const variants=[
    ([d])=>{delete d.request}, ([d])=>{d.request=1},
    ([,q,r,a])=>{q.request=r.request=a.request=0},
    ([,q,r,a])=>{q.request=r.request=a.request=1.5},
    ([,,r])=>{r.status=404}, ([,,r])=>{r.status=304},
    ([,,r,a])=>{r.event='Failed';r.failure=secret;a.event='Cancelled'},
    ([,,r,a])=>{r.event='Failed';a.event='Failed'},
    ([,,r])=>{r.address.origin='https://another.test'},
    ([,,r])=>{r.address.query=[secret]}, ([,,r])=>{r.destination='image'},
    ([,,r,a])=>{a.sequence=r.sequence}, ([,,,a])=>{a.generation=1},
    ([,,,a])=>{a.ticket++}, ([,,,a])=>{a.request++},
    ([,,,a])=>{a.event='Cancelled'}, ([,,,a])=>{a.event=['Applied']},
    (rows)=>{for(const row of rows)row.address.origin='https://another.test'}
  ]
  for (const mutate of [
    page=>{delete page.realmGeneration;for(const r of page.traces.resources)delete r.generation},
    page=>{for(const r of page.traces.resources)if(r.ticket===2)r.destination='style'},
    page=>{for(const r of page.traces.resources)if(r.ticket===2)r.ticket=0},
    page=>{page.traces.resources[0].sequence=0},
    page=>{for(const r of page.traces.resources)if(r.ticket===3)r.address.path='/other.css'}
  ]) {
    const copy=structuredClone(frames)
    mutate(copy[1].page)
    assert.throws(()=>verifyDocumentAssets(copy,stylesSite),{code:'ERR_ASSERTION'})
  }
  for (const ticket of [2,3]) for (const mutate of variants) {
    const copy=structuredClone(frames)
    const rows=copy[1].page.traces.resources.filter(t=>t.ticket===ticket)
    mutate(rows)
    assert.throws(()=>verifyDocumentAssets(copy,stylesSite),e=>e.code==='ERR_ASSERTION'&&!e.message.includes(secret))
  }
})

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
test('session actions need one fresh tap on the same rendered control before a visible answer', () => {
  const base = {eventCount:1,page:{generation:4,revision:12,surface:8}}
  const events = [{type:'tap',id:21,generation:4},{type:'tap',id:21,generation:4}]
  const origin = {surface:8,generation:4,realm:4,request:12,revision:12,node:22,control:21,empty:true,eventCount:1}
  const frame = {eventCount:2,label:'visitor-rest',origin,page:{generation:4,realmGeneration:4,request:12,revision:13,surface:8,nodes:{
    '#rest':{id:21,native:sized},
    '#rest-result':{id:22,text:'Sign in required',native:sized},
    '#reader':{text:'Visitor'}
  }}}
  verifyResponse(base,frame,events)
  for (const wrong of [undefined, ...[{surface:9},{generation:5},{realm:7},{request:19},{revision:13},
      {revision:11},{node:23},{control:32},{empty:false},{eventCount:0},{eventCount:2},
      {revision:12.5},{eventCount:1.5}].map(p=>({...origin,...p}))]) {
    assert.throws(()=>verifyResponse(base,{...frame,origin:wrong},events),assert.AssertionError)
  }
  const late = {...frame,eventCount:3,origin:{...origin,eventCount:2}}
  const paint = {type:'present',generation:4}
  verifyResponse(base,late,[events[0],paint,events[1]])
  const partial = {...late,origin:{...origin,eventCount:1.5}}
  assert.throws(()=>verifyResponse(base,partial,[events[0],paint,events[1]]),assert.AssertionError)
  const aliased = structuredClone(frame)
  aliased.page.nodes['#rest-result'].id=aliased.origin.node=21
  assert.throws(()=>verifyResponse(base,aliased,events),assert.AssertionError)
  assert.throws(()=>verifyResponse(base,late,[events[0],events[1],paint]),/Action predates/)
  const change = structuredClone(frame)
  change.label='expired-rest'
  change.page.nodes['#reader'].text='Subscriber'
  verifyResponse(base,change,[events[0],{...events[1],type:'activate'}])
  change.page.nodes['#rest-result'].text='Subscriber notes'
  assert.throws(()=>verifyResponse(base,change,events))
  change.label='member-rest'
  verifyResponse(base,change,events)

  const action = events[1]
  for (const altered of [{id:23},{generation:3},{type:'present'}]) {
    assert.throws(()=>verifyResponse(base,frame,[events[0],{...action,...altered}]))
  }
  assert.throws(()=>verifyResponse(base,{...frame,eventCount:1},events))
  assert.throws(()=>verifyResponse(base,{...frame,eventCount:3},[...events,action]))
  assert.throws(()=>verifyResponse(base,{...frame,eventCount:8},events))
  for (const replacement of [{revision:12},{generation:5},{surface:9}]) {
    assert.throws(()=>verifyResponse(base,{...frame,page:{...frame.page,...replacement}},events))
  }
  const missing=structuredClone(frame)
  delete missing.page.nodes['#rest'].id
  assert.throws(()=>verifyResponse(base,missing,[events[0],{type:'tap',generation:4}]))
  for (const damaged of [{w:0},{h:0},{visible:false},{attached:false}]) {
    const clipped=structuredClone(frame)
    clipped.page.nodes['#rest-result'].native={...sized,...damaged}
    assert.throws(()=>verifyResponse(base,clipped,events))
  }
})

test('AJAX cannot reuse a successful REST result or a stale role',()=>{
  const base = {eventCount:0,page:{generation:6,revision:7,surface:8}}
  const events = [{type:'activate',id:25,generation:6}]
  const nodes = {
    '#ajax':{id:25,native:sized},
    '#rest-result':{id:26,text:'Sign in required',native:sized},
    '#reader':{text:'Visitor'}
  }
  const origin = {surface:8,generation:6,realm:6,request:14,revision:7,node:26,control:25,empty:true,eventCount:0}
  const frame = {eventCount:1,label:'after-expiry-ajax',origin,
    page:{generation:6,realmGeneration:6,request:14,revision:8,surface:8,nodes}}
  assert.throws(()=>verifyResponse(base,frame,events))
  nodes['#ajax-result']={...nodes['#rest-result']}
  verifyResponse(base,frame,events)
  nodes['#reader'].text='Subscriber'
  assert.throws(()=>verifyResponse(base,frame,events))
})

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

test('a failed document navigation cannot reuse a complete page from the old request',async()=>{
  const args=probe(()=>sized)
  const run=args.device.command
  const secret='private-login-data'
  const capture=new Error('old page was accepted')
  let calls=0
  args.device.command=async op=>{
    const value=await run(op)
    if (op==='inspect') {
      calls++
      value.events.push({type:'navigation',kind:1,request:5,generation:1})
      value.events.push({type:'navigation',kind:7,request:5,generation:1,document:1,http:0,url:secret})
    }
    return value
  }
  await assert.rejects(exercise({...args,scripting:false,record:()=>{throw capture}}),
    e=>e.message==='Navigation failed (request 5, document 1, HTTP 0)')
  assert.equal(calls,1)
  assert.equal(args.ops.at(-1),'dispose')
})

test('navigation failures retain only numeric identifiers while cancellation stays distinct',async()=>{
  const args=probe(()=>sized)
  const original=args.device.command
  const fake='token-in-place-of-numeric-id'
  let fail=false
  args.device.command=async op=>{
    const result=await original(op)
    if (op==='inspect') result.events.push({type:'navigation',kind:fail?7:8,request:fake,document:fake,http:fake})
    return result
  }
  const accepted=new Error('captured home')
  const run=()=>exercise({...args,scripting:false,record:()=>{throw accepted}})
  await assert.rejects(run(),e=>e===accepted)
  fail=true
  await assert.rejects(run(),e=>e.message==='Navigation failed (request ?, document ?, HTTP ?)')
})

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

test('permission diagnostics distinguish a missing request, a sent reply and an aborted connection by visit', {timeout:30_000},t=>checkPermissionJournal(t,false))
test('permission diagnostics track the decimal port returned by the WordPress URL', {timeout:30_000},t=>checkPermissionJournal(t,true))

test('permission diagnostics reject malformed ports before creating a journal', t=>{
  const out=mkdtempSync(join(tmpdir(),'domport-progress-'))
  t.after(()=>rmSync(out,{recursive:true,force:true}))
  for(const port of ['','0','08123',' 8123','8123x','8e3','65536',-1,0,80.5,null,true]) {
    assert.throws(()=>journal({out,sha:'a'.repeat(40)},{key:'block-split',port},
      {kind:'native',platform:'android'},true),/canonical WordPress gateway port/)
  }
  assert(!existsSync(join(out,'diagnostics')))
})

async function checkPermissionJournal(t,urlPort) {
  const out=mkdtempSync(join(tmpdir(),'domport-progress-'))
  t.after(()=>rmSync(out,{recursive:true,force:true}))
  const secret='private-fragment'
  const tls=certificates()
  const pending=[]
  async function gateway() {
    const server=createServer(tls,(req,res)=>{
      pending.push(new Promise(resolve=>res.once('close',resolve)))
      if(req.method==='POST') return res.destroy()
      res.writeHead(403,{'Set-Cookie':secret})
      res.end(secret)
    })
    server.listen(0,'127.0.0.1')
    await once(server,'listening')
    t.after(()=>{server.close();server.closeAllConnections()})
    return server.address().port
  }
  const port=await gateway(), unrelated=await gateway()
  const hit=(dest,path,method='GET')=>new Promise((resolve,reject)=>{
    const req=request({host:'127.0.0.1',port:dest,ca:tls.ca,agent:false,method,path:path+'?id='+secret,
      headers:{Cookie:secret,'X-WP-Nonce':secret}}, res=>{
      res.resume()
      res.once('end',resolve)
    })
    req.on('error',reject)
    req.end(method==='POST' ? secret : '')
  })
  const url='/blog/wp-json/field-notes/v1/notebook'
  const sitePort=urlPort ? new URL('https://127.0.0.1:'+port).port : port
  const trace=journal({out,sha:'a'.repeat(40)},{key:'classic-blog',port:sitePort},
    {kind:'rn',platform:'android'},true)
  try {
    trace.visit('live')
    await hit(unrelated,url)
    await hit(port,'/'+secret)
    await hit(port,url)
    trace.visit('replay')
    await assert.rejects(hit(port,'/wp/wp-admin/admin-ajax.php','POST'),{code:'ECONNRESET'})
    // Neither the client's end nor ECONNRESET guarantees server close.
    assert.equal(pending.length,4)
    await Promise.all(pending)
  } finally {trace.finish(false)}
  await hit(port,url)
  const raw=readFileSync(join(out,'diagnostics','classic-blog','android-rn','scripts.jsonl'),'utf8')
  assert(!raw.includes(secret))
  const rows=raw.trim().split('\n').map(line=>JSON.parse(line))
  assert.deepEqual(rows.filter(row=>row.event==='gateway-requests'),[
    {event:'gateway-requests',mode:'live',count:2},
    {event:'gateway-requests',mode:'replay',count:1}
  ])
  const requests=rows.filter(row=>row.event==='permission-request')
  assert.deepEqual(requests.map(({event,ns,closedNs,...row})=>{
    assert.match(ns,/^\d+$/)
    assert.match(closedNs,/^\d+$/)
    assert(BigInt(ns)>0n && BigInt(closedNs)>=BigInt(ns))
    return row
  }),[
    {mode:'live',channel:'rest',status:403,finished:true},
    {mode:'replay',channel:'ajax',status:null,finished:false}
  ])
  assert.deepEqual(rows.at(-1),{event:'failed',phase:'replay'})
}

test('a client can read a permission response before the server closes it', {timeout:30_000},async t=>{
  const out=mkdtempSync(join(tmpdir(),'domport-close-'))
  t.after(()=>rmSync(out,{recursive:true,force:true}))
  const tls=certificates()
  const agent=new Agent({keepAlive:true,maxSockets:1})
  const closed=Promise.withResolvers()
  let response
  const server=createServer(tls,(_req,res)=>{
    response=res
    res.once('close',closed.resolve)
    // The client has the whole body. Hold back the server's end until
    // the journal has recorded what was known at the interruption.
    res.writeHead(403,{'Content-Length':'1'})
    res.write('x')
  })
  t.after(()=>{
    agent.destroy()
    server.close()
    server.closeAllConnections()
  })
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  const port=server.address().port
  const trace=journal({out,sha:'a'.repeat(40)},{key:'classic-root',port},
    {kind:'native',platform:'android'},true)
  trace.visit('live')
  try {
    const body=await new Promise((resolve,reject)=>{
      const req=request({host:'127.0.0.1',port,ca:tls.ca,agent,
        path:'/wp-json/field-notes/v1/notebook'},res=>{
        let text=''
        res.setEncoding('utf8')
        res.on('data',chunk=>{text+=chunk})
        res.once('error',reject)
        res.once('end',()=>resolve({text,complete:res.complete}))
      })
      req.once('error',reject)
      req.end()
    })
    assert.deepEqual(body,{text:'x',complete:true})
    assert.equal(response.closed,false)
    assert.equal(response.writableEnded,false)
  } finally {trace.finish(false)}
  const path=join(out,'diagnostics','classic-root','android-native','scripts.jsonl')
  const snapshot=readFileSync(path,'utf8')
  response.end()
  await closed.promise
  assert.equal(response.writableFinished,true)
  assert.equal(readFileSync(path,'utf8'),snapshot)
  const rows=snapshot.trim().split('\n').map(line=>JSON.parse(line))
  assert.deepEqual(rows.map(r=>r.event),['started','opening','gateway-requests','permission-request','failed'])
  const {ns,...pending}=rows[3]
  assert.match(ns,/^[1-9]\d*$/)
  assert.deepEqual(pending,{event:'permission-request',mode:'live',channel:'rest',
    closedNs:null,status:null,finished:false})
})

test('an idle gateway reports zero requests per visit only when script observation is enabled', t=>{
  const out=mkdtempSync(join(tmpdir(),'domport-idle-'))
  t.after(()=>rmSync(out,{recursive:true,force:true}))
  const device={kind:'rn',platform:'android'}
  const key='classic-root'
  const sha='a'.repeat(40)
  const folder=join(out,'diagnostics',key,'android-rn')
  // Use the deployment order. A document must leave the asset file for the scripts visit.
  for (const scripting of [false,true]) {
    const trace=journal({out,sha},{key,port:'8123'},device,scripting)
    trace.visit('live')
    trace.visit('replay')
    trace.finish(false)
    const assets=join(folder,'scripts-assets.json')
    assert.equal(existsSync(assets),scripting)
    if (scripting) assert.deepEqual(JSON.parse(readFileSync(assets,'utf8')),{sha,assets:[]})
    const path=join(folder,scripting?'scripts.jsonl':'document.jsonl')
    const rows=readFileSync(path,'utf8').trim().split('\n').map(line=>JSON.parse(line))
    assert.deepEqual(rows,[
      {event:'started',sha,scripting},
      {event:'opening',mode:'live'},
      {event:'opening',mode:'replay'},
      ...(scripting ? [
        {event:'gateway-requests',mode:'live',count:0},
        {event:'gateway-requests',mode:'replay',count:0}
      ] : []),
      {event:'failed',phase:'replay'}
    ])
  }
})

test('a failed fetch retains only supported transport error categories for its own ticket', t=>{
  const out=mkdtempSync(join(tmpdir(),'domport-send-'))
  t.after(()=>rmSync(out,{recursive:true,force:true}))
  const site={key:'classic-root'}
  const trace=journal({out,sha:'b'.repeat(40)},site,{kind:'native',platform:'android'},true)
  const sample=trace.visit('live')
  const secret='must-stay-private'
  const observed={builder:false,connect:false,timeout:false,request:true,body:false,io:'unexpected-eof'}
  const exchange={sequence:1,ticket:19,kind:'fetch-get',phase:'network-or-tls',status:0,bytes:0,local:false}
  function take(send,change={}) {
    const page={generation:4,revision:13,nodes:{'#rest':{id:21,native:sized}},
      exchange:{...exchange,...change,send}}
    sample('inspect',{page,events:[]},'member-rest')
  }
  take({...observed,message:secret,url:secret,headers:[secret]})
  const timeout={...observed,connect:true,timeout:true,io:'timed-out'}
  take(timeout,{phase:'timeout'})
  // A deadline can expire without an underlying I/O error. Retain only
  // classes the transport actually observed, even for identical phases.
  const deadline={...observed,timeout:true,io:'none'}
  take(deadline,{phase:'timeout'})
  for (const malformed of [null,[],secret,{io:'reset',request:{secret}}]) take(malformed)
  const invalid=[{io:secret},{io:['reset']},{connect:1},{builder:secret},{body:null},
    {request:undefined},{timeout:true}]
  for (const bad of invalid) take({...observed,...bad})
  for (const bad of [{phase:'pending'},{phase:'delivered'},{phase:'response-body'},{phase:'timeout'},
    {ticket:0},{ticket:1.1},{ticket:'19'},{sequence:0},{sequence:1.25},{sequence:Number.MAX_SAFE_INTEGER+1},
    {status:200},{bytes:1},{local:true}]) take(observed,bad)
  trace.finish(false)
  const raw=readFileSync(join(out,'diagnostics',site.key,'android-native','scripts.jsonl'),'utf8')
  assert(!raw.includes(secret))
  const probes=raw.trim().split('\n').map(JSON.parse).filter(r=>r.event==='inspect').map(r=>r.probe.exchange)
  assert.equal(probes.length,27)
  assert.deepEqual(probes[0],{...exchange,send:observed})
  assert.deepEqual(probes[1],{...exchange,phase:'timeout',send:timeout})
  assert.deepEqual(probes[2],{...exchange,phase:'timeout',send:deadline})
  for(const p of probes.slice(3)) assert(!Object.hasOwn(p,'send'))
})

test('a pending REST measurement retains only its private numeric progress after timeout', t=>{
  const out=mkdtempSync(join(tmpdir(),'domport-session-'))
  t.after(()=>rmSync(out,{recursive:true,force:true}))
  const site={key:'classic-root'}
  const trace=journal({out,sha:'a'.repeat(40)},site,{kind:'rn',platform:'android'},true)
  const sample=trace.visit('live')
  const secret='private-response'
  const failed={...sized,w:0,visible:false,y:secret}
  const reply={events:[{type:'tap',generation:3,id:21},{type:'tap',generation:4,id:21},
    {type:'tap',generation:4,id:22},{type:'present',id:21,generation:4}],
    page:{generation:4,revision:12,nodes:{'#rest':{id:21,native:sized},
      '#rest-result':{native:failed,text:secret}}}}
  sample('inspect',reply,'visitor-rest')
  reply.page.exchange={sequence:2,ticket:15,kind:'fetch-get',status:403,bytes:17,
    phase:'response-body',local:false,response:secret}
  sample('inspect',reply,'visitor-rest')
  reply.page.exchange={sequence:2.1,ticket:'15',kind:secret,status:secret,bytes:-1,
    phase:secret,local:secret,response:secret}
  sample('inspect',reply,'visitor-rest')
  assert.throws(()=>sample('inspect',reply,secret))
  trace.finish(false)
  const raw=readFileSync(join(out,'diagnostics',site.key,'android-rn','scripts.jsonl'),'utf8')
  const rows=raw.trim().split('\n').map(line=>JSON.parse(line))
  assert(!raw.includes(secret))
  assert.deepEqual(rows.map(row=>row.event),['started','opening','inspect','inspect','inspect','failed'])
  assert.deepEqual(rows.at(-2).probe.exchange,{sequence:null,ticket:null,kind:null,status:null,
    bytes:null,phase:null,local:null})
  assert.deepEqual(rows.at(-3).probe.exchange,{sequence:2,ticket:15,kind:'fetch-get',status:403,
    bytes:17,phase:'response-body',local:false})
  assert.deepEqual(rows.at(-4).probe,{pending:'visitor-rest',exchange:null,control:sized,
    answer:{...failed,y:null},actions:1})
  assert.equal(rows.at(-1).event,'failed')
})

test('logout diagnostics distinguish a rejected document from a matching presentation without storing private fields', t=>{
  const out=mkdtempSync(join(tmpdir(),'domport-session-'))
  t.after(()=>rmSync(out,{recursive:true,force:true}))
  const site={key:'classic-blog'}
  const trace=journal({out,sha:'a'.repeat(40)},site,{kind:'rn',platform:'android'},true)
  const sample=trace.visit('live')
  const secret='do-not-store'
  const pending={generation:6,revision:2,observedGeneration:4,observedRevision:9,
    elapsedMs:231.25,roundTripMs:70.5,request:secret,url:secret,
    events:[{type:'present',generation:4},{type:'mount',generation:6,text:secret}]}
  sample('inspect',pending,'logout')
  const matched={...pending,observedGeneration:6,observedRevision:2,
    page:{generation:6,revision:2,complete:true,nodes:{'#reader':{text:secret}}},
    events:[...pending.events,{type:'present',generation:6,cookie:secret}]}
  sample('inspect',matched,'logout')
  sample('inspect',{...matched,page:{...matched.page,nodes:{
    '#wp-submit':{native:{...sized,ready:true,clipped:false,cx:secret,cy:568,text:secret}}
  }}},'second-subscriber')
  for(const label of ['first-login','first-subscriber','second-login','second-subscriber','reload'])
    sample('inspect',{...pending,observedGeneration:secret,observedRevision:secret,elapsedMs:secret},label)
  assert.throws(()=>sample('inspect',pending,'step-2'))
  assert.throws(()=>sample('inspect',pending,secret))
  trace.finish(false)
  const raw=readFileSync(join(out,'diagnostics',site.key,'android-rn','scripts.jsonl'),'utf8')
  assert(!raw.includes(secret))
  const rows=raw.trim().split('\n').map(line=>JSON.parse(line))
  const polls=rows.filter(row=>row.event==='inspect').map(row=>row.probe)
  assert.equal(polls.length,8)
  assert.deepEqual(polls[0],{pending:'logout',hostGeneration:6,hostRevision:2,observedGeneration:4,
    observedRevision:9,elapsedMs:231.25,roundTripMs:70.5,mounted:true,presented:false,matched:false})
  assert.deepEqual(polls[1],{...polls[0],observedGeneration:6,observedRevision:2,presented:true,matched:true})
  assert.deepEqual(polls[2].submit,{...sized,ready:true,clipped:false,cx:null,cy:568})
  for (const poll of polls.slice(3)) {
    assert.equal(poll.observedGeneration,null)
    assert.equal(poll.observedRevision,null)
    assert.equal(poll.elapsedMs,null)
  }
  assert.equal(rows.at(-1).event,'failed')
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
        {event:secret,address:{path:'/other'},destination:secret,request:secret,ticket:2},
        {event:'Failed',destination:'style',ticket:3,failure:'network-or-tls'},
        {event:'Failed',destination:'font',ticket:4,failure:secret},
        {event:'Cancelled',destination:'style',ticket:3,failure:'network-timeout'}]}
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
  assert.equal(frame.resources[2].failure,'network-or-tls')
  assert.equal(frame.resources[3].failure,'unknown')
  assert(!Object.hasOwn(frame.resources[4],'failure'))
  assert.notEqual(frame.resources[1].asset,response.asset)
  assert.equal(proof.replay.responses[0].asset,response.asset)
  assert.equal(proof.replay.responses[0].reused,true)
  assert.equal(proof.replay.frames[0].label,null)
  assert.throws(()=>trace.verify({live:scope,replay}),{code:'EEXIST'})
  trace.finish(false)
})

// The button can end at the viewport edge while its newly laid-out answer
// is just below it. Scroll once, then sample again without another action.
function edgeScenario(t,change=()=>{}) {
  let now=0
  t.mock.method(performance,'now',()=>now)
  const events=[{type:'present',generation:4}],frames=[],ops=[]
  const result=(id,visible)=>({id,text:events.some(e=>e.id===id-1)?'Sign in required':'',native:{...sized,visible}})
  const control=(id,cy)=>({id,native:{...sized,cy,cx:100}})
  const device={
    platform:'android',kind:'native',start:async()=>({kind:'native'}),
    tap:async(x,y)=>{
      const id=y===545?21:25
      events.push({type:'tap',generation:4,id})
      ops.push(['tap',id])
    },
    command:async(op,data)=>{
      if(op==='open'||op==='dispose')return
      if(op==='reveal'){
        assert.deepEqual(data,{generation:4,node:26})
        ops.push(['reveal',data.generation,data.node])
        return
      }
      assert.equal(op,'inspect')
      now+=5000
      assert.equal(data.query.exchange,true)
      const shown=ops.some(row=>row[0]==='reveal')
      const exchange={sequence:events.length-1,ticket:events.length===1?0:events.length+10}
      const page={surface:8,generation:4,realmGeneration:4,request:20,revision:events.length,exchange,complete:true,address:{path:'/'},
        policy:{realm:'Web',installed:false,grants:0,dispatched:0},webViews:0,viewCount:5,
        nodes:{'#rest':control(21,545),'#rest-result':result(22,true),
          '#ajax':control(25,563),'#ajax-result':result(26,shown),'#reader':{text:'Visitor'}}}
      if (data.query.selectors.includes('#ajax-result')) change(page,shown,()=>{now+=25000})
      return {page,events:[...events],generation:page.generation,revision:page.revision}
    }
  }
  async function run(){
    const host=await open(device,{url:'https://example.test/'},true,frame=>frames.push(frame))
    try { await permissions(host,'visitor') } finally { await host.close() }
  }
  return {events,frames,ops,run}
}

test('a clipped answer is revealed once and recorded only after a fresh visible inspection',async t=>{
  const {events,frames,ops,run}=edgeScenario(t)
  await run()
  assert.deepEqual(ops,[['tap',21],['tap',25],['reveal',4,26]])
  assert.deepEqual(frames.map(f=>f.label),['visitor-rest','visitor-ajax'])
  assert.deepEqual(frames[1].origin,{surface:8,generation:4,realm:4,request:20,revision:2,node:26,
    control:25,empty:true,eventCount:2,exchange:{sequence:1,ticket:12}})
  verifyResponse(frames[0],frames[1],events)
})

test('a permission button cannot serve as its own output even if it has matching text',async t=>{
  // Use a stable, visible result. If alias detection is removed the read
  // resolves immediately, without a second guard or a timeout intervening.
  const page={generation:4,revision:3,complete:true,viewCount:2,webViews:0,
    policy:{realm:'Web',installed:false,grants:0,dispatched:0},
    nodes:{'#ajax-result':{id:26,native:{visible:true}}}}
  const host=await open({platform:'android',kind:'rn',start:async()=>({kind:'rn'}),
    async command(op) {
      if(op==='dispose')return
      assert.equal(op,'inspect')
      return {page,events:[{type:'present',generation:4}],generation:4,revision:3}
    }},{url:'https://example.test/'},true)
  try {
    const read=control=>host.read('answer',['#ajax-result'],undefined,
      {reveal:'#ajax-result',origin:{generation:4,node:26,control},quiet:true})
    assert.equal(await read(25),page)
    await assert.rejects(read(26),{code:'ERR_ASSERTION',message:'Control and response share an identity'})
  } finally { await host.close() }

  const scenario=edgeScenario(t,page=>{
    if (page.revision>2) page.nodes['#ajax-result'].id=page.nodes['#ajax'].id
  })
  await assert.rejects(scenario.run(),/Control and response share an identity/)
  assert.deepEqual(scenario.ops,[['tap',21],['tap',25]])
  assert.equal(scenario.frames.length,1)
})

test('a prefilled permission output is rejected before sending another action',async t=>{
  const scenario=edgeScenario(t,page=>{
    if (page.revision===2) page.nodes['#ajax-result'].text='Sign in required'
  })
  await assert.rejects(scenario.run(),/Session output already populated before visitor-ajax/)
  assert.deepEqual(scenario.ops,[['tap',21]])
  assert.equal(scenario.frames.length,1)
})

for (const [what,change] of [
  ['a replaced output',p=>{p.nodes['#ajax-result'].id=27}],
  ['a stale native revision',p=>{p.revision=2}],
  ['a different surface',p=>{p.surface=9}],
  ['a replaced realm',p=>{p.realmGeneration++}],
  ['a different document request',p=>{p.request++}]
]) {
  test('a permission result rejects '+what+' between the tap and the first answer',async t=>{
    const scenario=edgeScenario(t,page=>{
      if (page.revision>2) {
        page.nodes['#ajax-result'].native.visible=true
        change(page)
      }
    })
    await assert.rejects(scenario.run(),/Timed out on visitor-ajax/)
    assert.deepEqual(scenario.ops,[['tap',21],['tap',25]])
    assert.equal(scenario.frames.length,1)
  })
}

test('a reveal cannot replace the tapped control, response or original deadline',async t=>{
  const scenario=edgeScenario(t,(page,shown,expire)=>{
    if (shown) expire()
  })
  await assert.rejects(scenario.run(),/Timed out on visitor-ajax/)
  assert.deepEqual(scenario.ops,[['tap',21],['tap',25],['reveal',4,26]])
  assert.equal(scenario.frames.length,1)
})

for (const [what,change] of [
  ['still clipped',p=>{p.nodes['#ajax-result'].native.visible=false}],
  ['hidden button',p=>{p.nodes['#ajax'].native.visible=false}],
  ['changed role',p=>{p.nodes['#ajax-result'].text='Subscriber notes'}],
  ['different answer',p=>{p.nodes['#ajax-result'].id=27}],
  ['different control',p=>{p.nodes['#ajax'].id=27}],
  ['new document',p=>{p.generation++}],
]) {
  test('a revealed session frame rejects '+what,async t=>{
    const scenario=edgeScenario(t,(page,shown)=>{if(shown)change(page)})
    await assert.rejects(scenario.run(),/Timed out on visitor-ajax/)
    assert.deepEqual(scenario.ops,[['tap',21],['tap',25],['reveal',4,26]])
    assert.equal(scenario.frames.length,1)
  })
}

test('Android waits for the same post-edit window and control coordinates before submitting once',async()=>{
  const calls=[],events=[{type:'present',generation:6}]
  const sequence=[
    {x:20,cy:300,ready:false},{x:20,cy:300,ready:true},
    {x:20,cy:300,ready:false},{x:20,cy:300,ready:true},
    {x:20,cy:310,ready:true},{x:20,cy:310,ready:true,revision:5},
    {x:20,cy:310,ready:true,revision:5,handle:12},
    {x:20,cy:310,ready:true,revision:5,handle:12}
  ]
  const device={
    platform:'android',kind:'native',start:async()=>({kind:'native'}),
    tap:async(x,y)=>calls.push([x,y,sequence.length]),
    command:async(op,data)=>{
      if (op==='open'||op==='dispose')return
      if (op==='edit') {
        events.push({type:'edit',generation:6,id:12},{type:'ime-hidden',generation:6,frames:3,height:900})
        return {events}
      }
      assert.equal(op,'inspect')
      const key=data.query.selectors[0],editor=key==='#user_pass'
      const sample=editor?{x:20,cy:300,ready:true}:sequence.shift()
      assert.ok(sample)
      const {x,cy,ready,revision=4,handle=11}=sample
      const view={x,y:275,w:100,h:68,cx:70,cy,handle,ready,tapReady:ready,attached:true,visible:true,focused:editor}
      const page={generation:6,revision,complete:true,viewCount:2,webViews:0,
        androidBounds:{host:[0,0,1080,900],window:[0,0,1080,900]},
        policy:{realm:'Web',installed:false,grants:0,dispatched:0},
        nodes:{[key]:{id:editor?12:21,native:view}}}
      return {events:[...events],generation:6,revision,page}
    }
  }
  const host=await open(device,{url:'https://example.test/'},true)
  await host.fill('#user_pass','fixture')
  await host.tap('#wp-submit')
  assert.deepEqual(calls,[[70,310,0]])
  await host.close()
})


test('Android edits only the same stable field after focus, including with an open keyboard',async()=>{
  const key='#user_login',baseline={generation:6,revision:4}
  async function run(samples,expected,stale=false) {
    let extraReads=0
    const actions=[],events=[{type:'present',generation:6}]
    const host=await open({
      platform:'android',kind:'rn',start:async()=>({kind:'rn'}),
      tap:async(x,y)=>actions.push(['tap',x,y,samples.length]),
      async command(op,data) {
        if (op==='dispose') return
        if (op==='edit') {
          actions.push(['edit',data.generation,data.node,data.handle,samples.length])
          events.push({type:'edit',generation:6,id:12},{type:'ime-hidden',generation:6,frames:3,height:2025})
          return {events}
        }
        assert.equal(op,'inspect')
        assert.equal(data.query.selectors[0],key)
        if (!samples.length) {
          extraReads++
          throw new Error('Unexpected inspection after the final editor sample')
        }
        const [cy,focused=false,id=12,handle=11,tapReady=true,height=1205]=samples.shift()
        const native={x:20,y:cy-34,w:100,h:68,cx:70,cy,handle,ready:false,tapReady,
          attached:true,visible:true,focused}
        const bounds=[0,0,1080,height]
        return {...baseline,events:[...events],page:{...baseline,complete:true,viewCount:2,webViews:0,
          policy:{realm:'Web',installed:false,grants:0,dispatched:0},
          androidBounds:{host:bounds,window:bounds},nodes:{[key]:{id,native}}}}
      }
    },{url:'https://example.test/'},true)
    try {
      const fill=host.fill(key,'fixture')
      const [result]=await Promise.allSettled([fill])
      assert.equal(extraReads,0,'A replaced editor must stop observation immediately')
      assert.deepEqual(actions,expected)
      if (stale) {
        assert.equal(result.status,'rejected')
        assert.equal(result.reason.code,'ERR_ASSERTION')
        assert.equal(result.reason.message,'Stale editor '+key)
      } else if (result.status==='rejected') throw result.reason
    } finally { await host.close() }
  }
  const tap=['tap',70,310,1], edit=['edit',6,12,11,0]
  await run([[300],[310],[310],[310,true]],[tap,edit])
  await run([[310,true,12,11,false],[310,true],[310,true]],[edit])
  await run([[310,false,12,11,true,2025],[310],[310],[310,true]],[tap,edit])
  await run([[310],[310,true],[310,true]],[edit])
  for (const replacement of [[310,true,13],[310,true,12,99]]) {
    await run([[310],replacement],[],true)
    await run([[310],[310],replacement],[tap],true)
  }
})

test('one reveal preserves the original target and deadline before a tap',async t=>{
  let now=0
  t.mock.method(performance,'now',()=>now)
  for (const change of ['none','generation','node','revision','late','hidden','detached','last-tick','expired-reply']) {
    const calls=[],inspections=[]
    const start=now
    const device={platform:'android',kind:'rn',start:async()=>({kind:'rn'}),
      tap:async(x,y)=>calls.push([x,y]),
      command:async(op,data)=>{
        if (op==='dispose') return
        if (op==='reveal') {
          assert.deepEqual(data,{generation:3,node:8})
          calls.push(op)
          if(change==='late') now+=4500
          if(change==='last-tick'||change==='expired-reply') now+=4499
          return
        }
        assert.equal(op,'inspect')
        assert.equal(data.query.exchange,true)
        const revealed=calls.length>0
        if(revealed)inspections.push(now-start)
        if(revealed && change==='expired-reply')now++
        if (revealed && (change==='hidden'||change==='detached')) now+=3000
        const visible=revealed && change!=='hidden'
        const generation=visible&&change==='generation'?4:3
        const revision=!visible?7:change==='revision'?6:8
        const id=visible&&change==='node'?9:8
        const native={attached:!revealed || change!=='detached',visible,x:15,y:visible?220:2500,w:80,h:32,cx:55,cy:visible?236:2516}
        const page={generation,revision,complete:true,address:{path:'/'},viewCount:2,webViews:0,
          policy:{realm:'Web',installed:false,grants:0,dispatched:0},
          nodes:{'#end':{id,native}}}
        return {events:[],page,generation,revision}
      }}
    const host=await open(device,{url:'https://example.test/'},true)
    try {
      const action=host.tap('#end',undefined,{watch:['#status']})
      const [result]=await Promise.allSettled([action])
      if(change==='none'||change==='last-tick'){
        if(result.status==='rejected')throw result.reason
        assert.deepEqual(calls,['reveal',[55,236]])
        assert.deepEqual(inspections,[change==='none'?0:4499])
      }else{
        const timeout=['late','hidden','detached','expired-reply'].includes(change)
        assert.deepEqual(calls,['reveal'],'A hidden, detached or stale target cannot be tapped')
        if(change==='late')assert.deepEqual(inspections,[],'Deadline already reached')
        if(change==='expired-reply')assert.deepEqual(inspections,[4499])
        assert.equal(result.status,'rejected')
        assert.match(result.reason.message,timeout?/^Timed out on reveal #end /:/^Stale reveal for #end$/)
      }
    } finally { await host.close() }
  }
})

test('remote failures retain a single typed command result without accounts or response data', t => {
  const out = mkdtempSync(join(tmpdir(), 'domport-result-'))
  t.after(() => rmSync(out, { recursive:true, force:true }))
  const settings = { out, sha:'a'.repeat(40), stage:'w13', platform:'android', other:'CANARY' }
  const file = join(out, 'result.json')
  const failed = (step, options) => {
    try { checkedOutput(step, { stderr:'CANARY', ...options }) } catch (error) {
      error.ref = 'CANARY'
      return error
    }
    assert.fail('Expected a rejected fixture')
  }
  const cause = failed('up', { error:{ code:'ETIMEDOUT', message:'CANARY' } })
  for (const change of [{ sha:'x' }, { platform:'CANARY' }, { stage:'CANARY' }]) {
    assert.throws(() => recordFailure({ ...settings, ...change }, 'block-blog', cause))
  }
  assert.throws(() => recordFailure(settings, '../invalid', cause))
  assert(!existsSync(file))
  recordFailure(settings, 'block-blog', cause)
  const bytes = readFileSync(file, 'utf8')
  assert(!bytes.includes('CANARY'))
  assert.equal(statSync(file).mode & 0o077, 0)
  assert.deepEqual(JSON.parse(bytes), { sha:settings.sha, stage:'w13', platform:'android', status:'FAIL',
    phase:'WordPress block-blog up', command:{ step:'up', code:'ETIMEDOUT' } })
  assert.throws(() => recordFailure(settings, 'block-blog', failed('php', { status:1 })), { code:'EEXIST' })
  assert.equal(readFileSync(file, 'utf8'), bytes)
})

test('untrusted exceptions cannot impersonate WordPress command receipts', t => {
  for (const key of [null, 'classic-root']) {
    const out = mkdtempSync(join(tmpdir(), 'domport-result-'))
    t.after(() => rmSync(out, { recursive:true, force:true }))
    const settings = { out, sha:'f'.repeat(40), stage:'integration', platform:'ios' }
    const error = Object.assign(new Error('CANARY'), { step:'up', code:'ETIMEDOUT', command:{ step:'up' } })
    recordFailure(settings, key, error)
    const stored = JSON.parse(readFileSync(join(out, 'result.json'), 'utf8'))
    assert.deepEqual(stored, { sha:settings.sha, platform:'ios', stage:'integration', status:'FAIL',
      phase:key ? 'WordPress classic-root' : 'Remote host' })
  }
})

// The two actions of one visit share a client. Each of the next four visits
// can reuse its predecessor's numeric ticket IDs, but never its observations.
function webExchanges() {
  const frames=[],responses=[]
  for (const [i,name] of ['visitor','member','signed-out','expired','after-expiry'].entries()) {
    let exchange={sequence:0,ticket:0,kind:'',phase:'',status:0,bytes:0,local:false}
    for (const [index,channel] of ['rest','ajax'].entries()) {
      const status=[[401,403],[200,200],[401,403],[403,403],[401,403]][i][index]
      const bytes=102+i*2+index
      const origin={exchange:structuredClone(exchange)}
      exchange={sequence:index+1,ticket:12+index,kind:index?'xhr-post':'fetch-get',
        phase:'delivered',status,bytes,local:false}
      frames.push({label:name+'-'+channel,origin,page:{surface:3,realmGeneration:i+1,exchange}})
      responses.push({session:{[channel]:i+1},status,bytes})
    }
  }
  responses.unshift({session:{},status:200,bytes:750})
  return {frames,responses}
}

test('permission actions require a new web request and VM delivery of the matching response',()=>{
  const {frames,responses}=webExchanges()
  const secret='token-that-must-not-appear'
  verifyExchanges(frames,responses)
  const changes=[
    (f,r)=>f.splice(0,2),
    (f,r)=>{f.splice(0,2); r.splice(1,2)},
    (f,r)=>r.splice(1,1),
    (f,r)=>r[7].session.ajax=4,
    (f,r)=>r[7].session.rest='4',
    (f,r)=>r[7].session={ajax:4},
    f=>f[6].label='expired-ajax',
    f=>delete f[6].origin.exchange,
    f=>delete f[6].page.exchange,
    f=>delete f[6].page.exchange.local,
    f=>f[6].page.exchange.unexpected=secret,
    f=>f[6].page.exchange.send={builder:false,connect:false,timeout:false,request:true,body:false,io:'none'},
    f=>f[6].origin.exchange.sequence=-1,
    f=>{
      // Preserve both increments so that only the dirty starting sequence
      // distinguishes this from a new client with no prior JS requests.
      f[6].origin.exchange.sequence=1
      f[6].page.exchange.sequence=f[7].origin.exchange.sequence=2
      f[7].page.exchange.sequence=3
    },
    f=>f[6].origin.exchange.ticket=-1,
    f=>f[6].origin.exchange.ticket=1,
    f=>f[6].origin.exchange.phase='pending',
    f=>f[6].origin.exchange.status=403,
    f=>f[6].origin.exchange.bytes=1,
    f=>f[6].origin.exchange.kind='fetch-get',
    f=>f[6].origin.exchange.local=true,
    f=>{f[6].origin.exchange.sequence=2; f[6].origin.exchange.ticket=7; f[6].page.exchange.sequence=3
      f[7].origin.exchange.sequence=3; f[7].page.exchange.sequence=4},
    f=>f[7].page.realmGeneration=3,
    f=>f[7].page.surface=4,
    f=>f[7].origin.exchange.status=401,
    f=>f[7].origin.exchange.ticket=9,
    f=>f[7].page.exchange.ticket=12,
    f=>f[7].page.exchange.ticket=11,
    f=>f[6].page.exchange.sequence=0,
    f=>f[6].page.exchange.sequence=2,
    f=>f[7].page.exchange.sequence=2.5,
    f=>f[7].page.exchange.sequence=3,
    f=>f[7].page.exchange.ticket=2**53,
    f=>f[6].page.exchange.ticket=2**53,
    f=>f[6].page.exchange.ticket='12',
    f=>f[6].page.exchange.ticket=0,
    f=>f[6].page.exchange.kind='xhr-post',
    f=>f[7].page.exchange.kind='fetch-get',
    f=>f[6].page.exchange.phase='end',
    f=>f[7].page.exchange.phase='response-body',
    f=>f[7].page.exchange.phase=secret,
    f=>f[6].page.exchange.local=true,
    f=>f[7].page.exchange.local=0,
    f=>f[6].page.exchange.status=401,
    f=>f[7].page.exchange.status='403',
    f=>f[6].page.exchange.bytes--,
    (f,r)=>f[7].page.exchange.bytes=r[8].bytes=0,
    (f,r)=>f[7].page.exchange.bytes=r[8].bytes=1.5,
    (f,r)=>f[7].page.exchange.bytes=r[8].bytes='102',
    (f,r)=>r[7].status=401,
    (f,r)=>r[8].bytes++
  ]
  for (const change of changes) {
    const {frames:f,responses:r}=webExchanges()
    change(f,r)
    assert.throws(()=>verifyExchanges(f,r),e=>e.code==='ERR_ASSERTION'&&!e.message.includes(secret),
      'Accepted '+change.toString())
  }
  verifyExchanges(frames,responses)
})

// Queue order belongs to each script element. Async and deferred work may
// finish in another order. A new realm can reuse the same numeric elements.
function readerFrame(label='second-subscriber',generation=9) {
  const fixtures=[
    ['wp-includes/js/jquery/jquery.min.js','Blocking'],
    ['wp-includes/js/jquery/jquery-migrate.min.js','Blocking'],
    ['wp-content/mu-plugins/field-notes/header.js','Blocking'],
    ['wp-content/mu-plugins/field-notes/async.js','Async'],
    ['wp-content/mu-plugins/field-notes/deferred.js','Deferred'],
    ['wp-content/mu-plugins/field-notes/footer.js','Blocking'],
    ['wp-content/mu-plugins/field-notes/counter.mjs','Deferred']
  ]
  const frame=assetFrame(label,generation)
  const {page}=frame
  const {resources}=page.traces
  page.request=generation+100
  page.traces.scripts=[]
  for (const [index,[path,queue]] of fixtures.entries()) {
    const ticket=101+index,element=301+index
    for (const row of assetFrame(label,generation,[path]).page.traces.resources) {
      resources.push({...row,ticket,element,sequence:resources.length+1,
        destination:path.endsWith('.mjs')?'module':'script',request:row.request===null?null:ticket+400})
    }
    for (const event of ['Prepared','Started','Finished']) {
      const rows=page.traces.scripts
      rows.push({sequence:rows.length+1,request:page.request,generation,element,event,queue})
    }
  }
  return frame
}

test('reader scripts require a complete load and execution on the same document and element',()=>{
  const frames=[readerFrame('home',1),readerFrame()]
  const next=inputs=>verifyDocumentAssets(inputs,stylesSite,true)
  next(frames)
  verifyDocumentAssets([assetFrame('home',1)],stylesSite,false)
  next([assetFrame('first-login',2,loginStyles)])
  const secret='private-script-message'
  const changes=[
    (p,r,s)=>p.traces.resources=p.traces.resources.filter(x=>x.ticket!==106),
    (p,r,s)=>p.traces.scripts=p.traces.scripts.filter(x=>x.element!==306),
    (p,r)=>r[3].event='Failed',
    (p,r)=>r[1].element=17,
    (p,r)=>r[2].status=503,
    (p,r)=>r.forEach(x=>x.element=302),
    (p,r)=>r.forEach(x=>x.element='306'),
    (p,r)=>r.forEach(x=>x.destination='module'),
    (p,r)=>r.forEach(x=>x.address.query=['ver',secret]),
    (p,r)=>r.forEach(x=>x.address.fragment=secret),
    (p,r)=>r.forEach(x=>x.address.path=x.address.path.replace('footer.js','header.js')),
    (p,r)=>p.traces.resources.push(...r.map((x,i)=>({...x,ticket:205,element:802,sequence:100+i}))),
    (p,r,s)=>s[1].event='Prepared',
    (p,r,s)=>s[2].event='Exception',
    (p,r,s)=>s[2].failure=secret,
    (p,r,s)=>s[2].request--,
    (p,r,s)=>s[2].generation=1,
    (p,r,s)=>s.forEach(x=>x.queue='Async'),
    (p,r,s)=>s[2].element=997,
    (p,r,s)=>s[1].sequence=s[0].sequence,
    (p,r,s)=>s[1].sequence=s[0].sequence+0.5,
    (p,r,s)=>p.traces.scripts.push({...s[2],sequence:703}),
    (p,r,s)=>p.traces.scripts.push({...s[2],event:'Exception',failure:secret,sequence:703}),
    (p,r,s)=>p.traces.scripts.find(x=>x.element===307).queue='Blocking',
    (p,r,s)=>p.traces.scripts.find(x=>x.element===303).queue='Deferred',
    p=>delete p.traces.scripts,
    p=>p.request=0
  ]
  for (const change of changes) {
    const copy=structuredClone(frames)
    const p=copy[1].page
    change(p,p.traces.resources.filter(x=>x.ticket===106),p.traces.scripts.filter(x=>x.element===306))
    assert.throws(()=>next(copy),e=>e.code==='ERR_ASSERTION'&&!e.message.includes(secret),'Accepted '+change)
  }
  next(frames)
})

test('partial reader loads retain counts and closed failure categories before a missing answer',t=>{
  const out=mkdtempSync(join(tmpdir(),'domport-reader-'))
  t.after(()=>rmSync(out,{recursive:true,force:true}))
  const trace=journal({out,sha:'3'.repeat(40)},stylesSite,{platform:'android',kind:'native'},true)
  const sample=trace.visit('replay')
  const frame=readerFrame()
  const {resources,scripts}=frame.page.traces
  const secret='private-detail'
  const css=resources.find(r=>r.ticket===1&&r.event==='Applied')
  Object.assign(css,{event:'Failed',failure:'network-or-tls'})
  resources.push({event:'Failed',ticket:0.6,request:secret,element:-1,failure:secret,address:{path:secret}})
  resources.push({event:'Cancelled',ticket:98,request:99,element:306,failure:secret})
  const end=scripts.find(s=>s.element===306&&s.event==='Finished')
  Object.assign(end,{event:'Exception',failure:secret})
  sample(frame.label,frame)
  trace.finish(false)
  const raw=readFileSync(join(out,'diagnostics',stylesSite.key,'android-native','scripts.jsonl'),'utf8')
  assert(!raw.includes(secret)&&!raw.includes(stylesSite.origin)&&!raw.includes('wp-content'))
  const rows=raw.trim().split('\n').map(line=>JSON.parse(line))
  assert.deepEqual(rows.map(row=>row.event),['started','opening',frame.label,'failed'])
  const {loads}=rows.at(-2)
  assert.deepEqual(loads.styles,{ticket:1,element:null,received:200,applied:0,finished:0})
  assert.deepEqual(loads.jquery,{ticket:101,element:301,received:200,applied:1,finished:1})
  assert.deepEqual(loads.footer,{ticket:106,element:306,received:200,applied:1,finished:0})
  assert.deepEqual(loads.exceptions,[306])
  assert.deepEqual(loads.failures,[
    {ticket:1,request:21,element:null,cause:'network-or-tls'},
    {ticket:null,request:null,element:null,cause:'unknown'},
    {ticket:98,request:99,element:306,cause:'cancelled'}
  ])
})

test('resource send categories require an unambiguous pre-header failure', t=>{
  const out=mkdtempSync(join(tmpdir(),'domport-resource-send-'))
  t.after(()=>rmSync(out,{recursive:true,force:true}))
  const trace=journal({out,sha:'6'.repeat(40)},stylesSite,{platform:'ios',kind:'rn'},true)
  const sample=trace.visit('live')
  const secret='private-credential'
  const detail={builder:false,connect:true,timeout:false,request:true,body:false,io:'reset'}
  const timeout={...detail,timeout:true,io:'timed-out'}
  const base={event:'Failed',ticket:6,sequence:9,request:17,element:49,
    failure:'network-or-tls',send:{...detail,url:secret,cookie:secret}}
  const frame=readerFrame()
  const rows=frame.page.traces.resources=[
    base,{...base,sequence:10},{...base,failure:'network-timeout',send:timeout},
    ...[
      {event:'Cancelled'},{failure:'network-timeout'},{failure:'network-mime'},{status:200},
      {ticket:0},{ticket:'6'},{request:0},{request:'17'},{sequence:0},{sequence:0.5},
      {send:{...detail,timeout:true}},{send:{...detail,io:[detail.io]}},
      {send:{...detail,body:1}},{send:{...detail,io:secret}},{send:null}
    ].map(change=>({...base,...change}))
  ]
  sample(frame.label,frame)
  trace.finish(false)
  const raw=readFileSync(join(out,'diagnostics',stylesSite.key,'ios-rn','scripts.jsonl'),'utf8')
  assert(!raw.includes(secret))
  const {loads:{failures}}=JSON.parse(raw.trim().split('\n').at(-2))
  assert.equal(failures.length,rows.length)
  const failed={ticket:6,request:17,element:49,cause:'network-or-tls',send:detail}
  assert.deepEqual(failures.slice(0,3),[failed,failed,{...failed,cause:'network-timeout',send:timeout}])
  assert.equal(failures[3].cause,'cancelled')
  for (const [i,row] of failures.entries()) {
    if (i>=3) assert(!Object.hasOwn(row,'send'),'unexpected detail at '+i)
  }
})

test('script asset observations bind exact routes and visits to socket reuse', {timeout:30_000},async t=>{
  const out=mkdtempSync(join(tmpdir(),'domport-script-assets-'))
  t.after(()=>rmSync(out,{recursive:true,force:true}))
  const tls=certificates()
  const agent=new Agent({keepAlive:true,maxSockets:1})
  t.after(()=>agent.destroy())
  const secret='private-query'
  const css='/wp-content/mu-plugins/field-notes/notes.css'
  const footer='/wp-content/mu-plugins/field-notes/footer.js'
  const jquery='/wp-includes/js/jquery/jquery.min.js'
  const pending=[]
  let open
  async function listener() {
    const server=createServer(tls,(req,res)=>{
      pending.push(new Promise(resolve=>res.once('close',resolve)))
      if (req.headers['x-test']==='abort') return res.destroy()
      res.writeHead(req.headers['x-test']==='missing'?404:200,{'Content-Length':1,'Set-Cookie':secret})
      if (req.headers['x-test']==='pause') {
        open=res
        return res.write('x')
      }
      res.end('x')
    })
    server.listen(0,'127.0.0.1')
    await once(server,'listening')
    t.after(()=>{server.close();server.closeAllConnections()})
    return server.address().port
  }
  const port=await listener(),other=await listener()
  const hit=(port,path,action='ok',method='GET')=>new Promise((resolve,reject)=>{
    const req=request({agent,port,host:'127.0.0.1',ca:tls.ca,method,path:path+'?token='+secret,
      headers:{Cookie:secret,'X-Test':action}},res=>{
      res.on('error',reject)
      res.resume()
      res.once('end',resolve)
    })
    req.on('error',reject)
    req.end()
  })
  for (const [layout,base] of [['blog','/blog'],['split','/wp'],['root','']]) {
    const key='classic-'+layout
    const sha='9'.repeat(40)
    const site={key,port:String(port),coreURL:'https://site.test'+base+'/'}
    const trace=journal({out,sha},site,{kind:'rn',platform:'android'},true)
    try {
      await hit(port,base+jquery)
      trace.visit('live')
      await hit(other,base+footer)
      await hit(port,'/wrong'+base+jquery)
      await hit(port,base+jquery+'.map')
      await hit(port,base+jquery+'?bad=%ZZ')
      await hit(port,base+jquery,'ok','POST')
      await hit(port,base+css)
      await hit(port,base+jquery,'missing')
      trace.visit('replay')
      await assert.rejects(hit(port,base+footer,'abort'),{code:'ECONNRESET'})
      await hit(port,base+jquery)
      await Promise.all(pending)
      await hit(port,base+footer,'pause')
    } finally {trace.finish(false)}
    const file=join(out,'diagnostics',key,'android-rn','scripts-assets.json')
    const raw=readFileSync(file,'utf8')
    open.end()
    await Promise.all(pending)
    assert.equal(readFileSync(file,'utf8'),raw)
    assert.equal(statSync(file).mode & 0o777,0o600)
    assert(!raw.includes(secret)&&!raw.includes('wp-')&&!raw.includes('127.0.0.1'))
    const snapshot=JSON.parse(raw)
    assert.deepEqual(Object.keys(snapshot).sort(),['assets','sha'])
    assert.equal(snapshot.sha,sha)
    assert.deepEqual(snapshot.assets.map(({ns,closedNs,...row},i)=>{
      assert.match(ns,/^[1-9]\d*$/)
      if (i===4) assert.equal(closedNs,null)
      else {
        assert.match(closedNs,/^[1-9]\d*$/)
        assert(BigInt(closedNs)>=BigInt(ns))
      }
      return row
    }),[
      {mode:'live',role:'styles',conn:1,ordinal:5,status:200,finished:true},
      {mode:'live',role:'jquery',conn:1,ordinal:6,status:404,finished:true},
      {mode:'replay',role:'footer',conn:1,ordinal:7,status:null,finished:false},
      {mode:'replay',role:'jquery',conn:2,ordinal:1,status:200,finished:true},
      {mode:'replay',role:'footer',conn:2,ordinal:2,status:null,finished:false}
    ])
  }
})
