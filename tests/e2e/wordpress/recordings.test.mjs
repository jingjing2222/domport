import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:https'
import { test } from 'node:test'
import { certificates,exchange,withGateway } from '../../sites/wordpress/gateway.mjs'
import { checkSecrets } from '../../sites/wordpress/verify.mjs'
import { verifyRecording } from './recordings.mjs'

test('a real conditional module race preserves both captured packets and ordered session identities',async()=>{
  const tls = certificates()
  const tag = '"private-static-validator"'
  const cookie = 'wordpress_logged_in_site=private-session-value'
  const secret = 'private-rest-value'
  const script = '/wp-includes/shared.mjs?ver=private-version'
  let requests = 0
  const service = createServer(tls,(req,res)=>{
    // Distinguish the original packets without changing their policies.
    res.setHeader('Date',new Date(Date.UTC(2025,0,1,0,0,++requests)).toUTCString())
    if (req.url.startsWith('/wp-content/private-')) {
      const mode = req.url.split('-').at(-1)
      if (mode === 'cache.js') res.setHeader('Cache-Control','private')
      if (mode === 'vary.js') res.setHeader('Vary','Cookie')
      if (mode === 'issued.js') res.setHeader('Set-Cookie','private=opaque')
      if (mode === 'etag.js') res.setHeader('ETag',req.headers.cookie ? '"member"' : '"guest"')
      res.end(mode === 'body.js' && req.headers.cookie ? 'member' : 'guest')
      return
    }
    if (req.url === '/wp-login.php') {
      res.writeHead(302,{'Set-Cookie':cookie+'; Path=/; HttpOnly; Secure',Location:'/'})
    } else if (req.url.startsWith('/wp-json/')) {
      res.setHeader('content-type','application/json')
    } else {
      res.setHeader('etag',tag)
      if (req.headers['if-none-match']===tag) res.statusCode = 304
      else res.setHeader('content-type','application/javascript')
    }
    res.end('original')
  })
  service.listen({host:'127.0.0.1',port:0})
  await once(service,'listening')
  const upstream = {url:'https://127.0.0.1:'+service.address().port,ca:tls.ca}
  try {
    await withGateway(upstream,async({origin,ca,pair})=>{
      const get = (url, headers={}) => exchange(origin+url,ca,{headers})
      const tape = await pair(async mode=>{
        const cold = mode==='live'
        const auth = {cookie}, conditional = {'if-none-match':tag}
        await get(script)
        await get(script,cold ? conditional : {})
        await get('/wp-content/omitted.png')
        if (cold) await get('/wp-content/omitted.png')
        await get('/wp-content/repeated.css')
        if (!cold) await get('/wp-content/repeated.css')
        await exchange(origin+'/wp-login.php',ca,{method:'POST'},'private-password')
        await get(script,{...auth,...conditional})
        await get(script,cold ? auth : {...auth,...conditional})
        await get('/wp-json/notes',{...auth,'x-wp-nonce':secret})
        const page = {realmGeneration:5,localResponses:[{origin,path:'/wp-content/omitted.png',request:10}]}
        return {frames:[{page},{page}]}
      },{sessions:true})
      assert.equal(requests,9)
      checkSecrets(tape,[cookie,secret,tag,'private-version','private-password'])
      const observed = verifyRecording(tape.live,tape.replay,origin)
      assert.equal(observed.mutable,2)
      assert.deepEqual(observed.immutable,{ live:7,replay:7,omissions:3,repeats:3,localHits:[1,1],
        revalidated:[2,2],sessionRuns:4,skippedRequests:1,extraRequests:1 })
      // Both the guest and member repeated a previous immutable response.
      // Keep each bound to the exact credentials of its own original packet.
      for (const i of [1,4,7]) {
        const copy = tape.replay.responses[i]
        const original = tape.live.responses[copy.capture.source]
        assert.equal(copy.reused,true)
        assert.equal(copy.capture.request,original.capture.request)
        assert.deepEqual(copy.session.sent,i===7?[1]:[])
        assert.deepEqual(copy.session,original.session)
        assert.equal(copy.headersSHA256,original.headersSHA256)
      }
      // Removing every request by the member for the same immutable module
      // must fail even though both response bodies were already delivered.
      const missing = structuredClone(tape.replay)
      missing.responses.splice(6,2)
      const moduleRoute = tape.live.responses[0].capture.route
      assert.throws(()=>verifyRecording(tape.live,missing,origin),
        new RegExp('Missing immutable session for route '+moduleRoute+'\\b'))
      const invalid = alter => {
        const changed = structuredClone(tape.replay)
        alter(changed.responses)
        assert.throws(()=>verifyRecording(tape.live,changed,origin))
      }
      invalid(rows=>{rows[0].capture.variant=rows[6].capture.variant})
      invalid(rows=>{rows[6].capture.conditional=false})
      invalid(rows=>{rows[0].capture.originSHA256='f'.repeat(64)})
      invalid(rows=>{rows[1].session.sent=[1]})
      invalid(rows=>{rows[1].capture.source=7})
      const originals = structuredClone(tape.live)
      originals.responses[7].capture.variant=originals.responses[0].capture.variant
      assert.throws(()=>verifyRecording(originals,tape.replay,origin),/credential context/)
      invalid(rows=>{rows[1].session=rows[6].session;rows[1].capture.request=rows[6].capture.request})
      invalid(rows=>{rows[0].headersSHA256='f'.repeat(64)})
      invalid(rows=>{rows[0].schedule[0].size++})
      invalid(rows=>{rows[0].sha256='f'.repeat(64)})
      invalid(rows=>{rows[0].cookiePaths.push('/')})
      invalid(rows=>{rows[1]=structuredClone(rows[0])})
      invalid(rows=>{rows[2].reused=true})
      invalid(rows=>{rows[4].reused=false})
      invalid(rows=>{rows[5].reused=true})
      invalid(rows=>{rows[5].session.issued[0].id++})
      invalid(rows=>{rows.pop()})
      invalid(rows=>{rows.push(structuredClone(rows.at(-1)))})
      invalid(rows=>{[rows[5],rows[8]]=[rows[8],rows[5]]})
      for (const reason of ['cache','vary','issued','etag','body']) {
        const path = '/wp-content/private-'+reason+'.js'
        await assert.rejects(pair(async mode=>{
          await get(path)
          await get(path,{cookie})
          if (mode==='replay') await get(path,{cookie})
        },{sessions:true}),/Unrecorded replay|Private replay cannot repeat/)
      }
      for (const headers of [{cookie},{'x-wp-nonce':secret},{authorization:'Bearer private-code'}])
        await assert.rejects(pair(mode=>get(script,mode==='live'?{}:headers),{sessions:true}),/Unrecorded replay/)
      // A member validator must not satisfy a missing guest validator, even
      // if the two original public responses have exactly the same ETag.
      await assert.rejects(pair(async mode=>{
        await get(script)
        await get(script,{cookie,'if-none-match':tag})
        if (mode==='replay') await get(script,{'if-none-match':tag})
      },{sessions:true}),/Unrecorded replay/)
    })
  } finally {
    service.closeAllConnections()
    await new Promise(resolve=>service.close(resolve))
  }
})

test('a delayed static frame can repeat only its own captured public response',async()=>{
  const tls = certificates()
  const frame = '/wp-content/mu-plugins/field-notes/forecast.html'
  const validator = '"fixture-validator"'
  let visits = 0
  const service = createServer(tls,(req,res)=>{
    visits++
    res.setHeader('Content-Type','text/html')
    res.setHeader('ETag',validator)
    if (req.headers['if-none-match']===validator) res.statusCode = 304
    if (req.url.endsWith('?member')) res.setHeader('Cache-Control','private')
    res.end('seven days')
  })
  service.listen({host:'127.0.0.1',port:0})
  await once(service,'listening')
  try {
    const upstream = {url:'https://127.0.0.1:'+service.address().port,ca:tls.ca}
    await withGateway(upstream,async({origin,ca,pair})=>{
      const get = (path,headers={}) => exchange(origin+path,ca,{headers})
      const conditional = {'if-none-match':validator}
      const repeat = (path,extra={},sessions=true) => pair(async mode=>{
        await get(path)
        await get(path,conditional)
        if (mode==='replay') {
          await get(path,extra)
          await get(path,conditional)
        }
        return {frames:[]}
      },{sessions})
      const tape = await repeat(frame)
      assert.equal(visits,2)
      assert.deepEqual(tape.replay.responses.map(r=>[r.status,r.capture.source,r.reused]),
        [[200,0,false],[304,1,false],[200,0,true],[304,1,true]])
      assert.equal(verifyRecording(tape.live,tape.replay,origin).immutable.repeats,2)
      for (const operation of [
        ()=>repeat('/wp-content/mu-plugins/field-notes/private.html'),
        ()=>repeat(frame+'?member'),
        ()=>repeat(frame,{cookie:'wordpress_logged_in_f=member'}),
        ()=>repeat(frame,{'if-none-match':'"different"'}),
        ()=>repeat(frame,{},false)
      ]) await assert.rejects(operation,/Unrecorded replay/)
    })
  } finally {
    service.closeAllConnections()
    await new Promise(resolve=>service.close(resolve))
  }
})

// A replay may issue fewer or more requests for a public script. Keep the
// bytes and ETag constant while changing the headers on one response.
const conditional = {'if-none-match':'"module"'}
const excess = /Unrecorded replay|Private replay cannot repeat/
async function withScript(use) {
  const tls = certificates()
  let count,changes
  const service = createServer(tls,(req,res)=>{
    const update = changes[count++] ?? {}
    const checked = req.headers['if-none-match'] === '"module"'
    const fields = { Date:new Date(Date.UTC(2025,0,1,0,0,count)).toUTCString(),
      ETag:'"module"', 'Cache-Control':'public, max-age=60', 'X-Private-Test':'private-response-canary',
      ...(!checked && {'Content-Type':'text/javascript'}), ...update }
    const reversed = Object.entries(fields).reverse().map(([k,v])=>[k.toLowerCase(),v])
    res.writeHead(checked ? 304 : 200,count === 1 ? fields : Object.fromEntries(reversed))
    res.end(checked ? undefined : 'window.loaded = true')
  })
  service.listen(0,'127.0.0.1')
  await once(service,'listening')
  try {
    const upstream = {url:'https://127.0.0.1:'+service.address().port,ca:tls.ca}
    await withGateway(upstream,async({origin,ca,pair})=>{
      const record = async (updates,{extra=false,sessions=true,requests=[{},{}]}={})=>{
        count = 0
        changes = updates
        const tape = await pair(async mode=>{
          const order = mode === 'replay' && extra ? [...requests,requests[0]] : requests
          for (const headers of order) await exchange(origin+'/wp-includes/js/module.js',ca,{headers})
          return {frames:[]}
        },{sessions})
        assert.equal(count,requests.length)
        checkSecrets(tape,['private-response-canary'])
        return tape
      }
      await use(record,origin)
    })
  } finally {
    service.closeAllConnections()
    await new Promise(resolve=>service.close(resolve))
  }
}

test('Date, header order and a replaced length do not prevent a public repeat',()=>withScript(async(record,origin)=>{
  for (const sessions of [true,false]) {
    const length = String(Buffer.byteLength('window.loaded = true'))
    const tape = await record([{}, {'Content-Length':length}],{extra:true,sessions})
    const rows = tape.replay.responses
    assert.deepEqual(rows.map(r=>r.reused),[false,false,true])
    assert.notEqual(rows[0].headersSHA256,rows[1].headersSHA256)
    assert.equal(rows[2].headersSHA256,rows[0].headersSHA256)
    if (sessions) assert.equal(verifyRecording(tape.live,tape.replay,origin).immutable.repeats,1)
  }
}))

test('identical script bytes with distinct response policies require exact replay',()=>withScript(async(record,origin)=>{
  for (const [field,value] of Object.entries({
    'Content-Type':'text/plain', 'X-Content-Type-Options':'nosniff', 'Cache-Control':'public, max-age=61',
    'Access-Control-Allow-Origin':'https://example.invalid', 'Content-Encoding':'identity'
  })) {
    const updates = [{},{[field]:value}]
    const {live,replay} = await record(updates)
    assert.equal(live.responses[0].sha256,live.responses[1].sha256)
    assert.deepEqual(replay.responses,live.responses)
    assert.deepEqual(live.responses.map(r=>r.capture.shareable),[false,false],field)
    assert.equal(verifyRecording(live,replay,origin).mutable,2)
    const reversed = {...replay,responses:[...replay.responses].reverse()}
    assert.throws(()=>verifyRecording(live,reversed,origin),/Duplicate or reordered captured response/)
    const fewer = {...replay,responses:replay.responses.slice(0,1)}
    assert.throws(()=>verifyRecording(live,fewer,origin),/mutable request was omitted/)
    for (const sessions of [true,false]) await assert.rejects(record(updates,{extra:true,sessions}),excess)
  }
  const last = [{},{},{'X-Content-Type-Options':'nosniff'}]
  await assert.rejects(record(last,{extra:true,sessions:false,requests:[{},{},{}]}),excess)
}))

test('different credential and validator variants cannot hide a policy change',()=>withScript(async record=>{
  const auth = {cookie:'wordpress_logged_in_site=member'}
  const stale = {'if-none-match':'"stale"'}
  for (const headers of [auth,stale]) {
    const changes = [{},{'X-Content-Type-Options':'nosniff'}]
    await assert.rejects(record(changes,{extra:true,requests:[{},headers]}),excess)
  }
}))

test('a conditional reply may omit the MIME type but cannot contradict it',()=>withScript(async(record,origin)=>{
  for (const requests of [[{},conditional],[conditional,{}]]) {
    const {live,replay} = await record([],{extra:true,requests})
    assert.equal(verifyRecording(live,replay,origin).immutable.repeats,1)
    const index = requests.indexOf(conditional)
    const changes = requests.map(h=>h===conditional ? {'Content-Type':'text/plain'} : {})
    await assert.rejects(record(changes,{extra:true,requests}),excess)
    live.responses[index].type = 'text/plain'
    assert.throws(()=>verifyRecording(live,replay,origin),/validator changed content type/)
  }
}))

test('changing a second 304 prevents extra copies even when both fit the 200',()=>withScript(async record=>{
  const requests = [{},conditional,conditional]
  const changes = [{},{},{'Content-Type':'text/javascript'}]
  const {live,replay} = await record(changes,{requests})
  assert.deepEqual(live.responses.map(r=>r.status),[200,304,304])
  assert.deepEqual(live.responses.map(r=>r.capture.shareable),[false,false,false])
  assert.deepEqual(replay.responses,live.responses)
  await assert.rejects(record(changes,{extra:true,requests}),excess)
}))

test('the public audit compares omitted script replies across variants',()=>withScript(async(record,origin)=>{
  const {live,replay} = await record([],{requests:[{},{'if-none-match':'"old"'}]})
  const split = structuredClone({live,replay})
  for (const record of [split.live,split.replay]) record.responses[1].capture.shareable = false
  assert.throws(()=>verifyRecording(split.live,split.replay,origin),/sharing policy changed within a route/)
  replay.responses.pop()
  assert.equal(verifyRecording(live,replay,origin).immutable.omissions,1)
  for (const [field,value] of [['type','text/plain'],['bytes',1],['sha256','0'.repeat(64)]]) {
    const bad = structuredClone(live)
    bad.responses[1][field] = value
    assert.throws(()=>verifyRecording(bad,replay,origin),/Shared WordPress representation changed/)
  }
}))
