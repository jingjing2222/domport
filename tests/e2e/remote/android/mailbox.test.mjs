import test from 'node:test'
import assert from 'node:assert/strict'
import { mailbox } from './mailbox.mjs'

const owner = '12345678-aaaa-bbbb-cccc-123456789abc'
const other = '00000000-aaaa-bbbb-cccc-111111111111'
const secret = 'NEVER_INCLUDE_THE_POST_BODY'
function harness() {
  const state = {
    now:0, reads:0, writes:0, requested:null,
    reply: () => JSON.stringify(state.ack()),
    ack: () => ({id:state.requested.id,session:state.requested.session,
      op:state.requested.op,owner,kind:'rn',nativeClass:'dev.domport.DomportView'}),
    marker: () => JSON.stringify({...state.ack(),stage:'document'})
  }
  state.send = mailbox({kind:'rn', now:()=>state.now,
    wait: async ms => { state.now+=ms },
    publish: async row => { state.writes++; state.requested=row },
    read: async () => { state.reads++; return state.reply() }, progress: async () => state.marker()})
  return state
}

test('an operation is published once and only an absent reply is pending',async()=>{
  const h=harness()
  await assert.rejects(h.send('edit'),/handshake required/)
  const hello=await h.send('hello')
  assert.deepEqual(hello,{id:1,kind:'rn',nativeClass:'dev.domport.DomportView'})
  const first=h.requested.session
  h.reply=()=>h.reads<4 ? '' : JSON.stringify({...h.ack(),value:17})
  const request=h.send('inspect',{session:'wrong',id:99,op:'edit',owner:other})
  const sent={...h.requested}
  // A malformed envelope may itself prevent a reply. Assert the transmitted
  // identity separately so rejection cannot stand in for the intended check.
  const reply=await request.catch(()=>null)
  assert.deepEqual(sent,{session:first,id:2,op:'inspect',owner})
  assert.equal(reply?.value,17)
  assert.equal(h.requested.id,2)
  assert.equal(h.requested.op,'inspect')
  assert.equal(h.requested.owner,owner)
  assert.equal(h.requested.session,first)
  assert.equal(h.writes,2)
  assert.equal(h.reads,4)
  assert.equal(h.now,60)
  await h.send('dispose')
  await assert.rejects(h.send('inspect'),/handshake required/)
  await h.send('hello')
  assert.notEqual(h.requested.session,first)
})

test('reject an old session, controller, sequence or operation even with a plausible snapshot',async()=>{
  for (const diff of [{id:1},{session:'older-run'},{op:'edit'},{owner:other},{owner:null}]) {
    const h=harness()
    await h.send('hello')
    h.reply=()=>JSON.stringify({...h.ack(),...diff,page:{generation:1,revision:1,complete:true}})
    await assert.rejects(h.send('inspect'),/mismatched response/)
    assert.equal(h.reads,2)
    assert.equal(h.writes,2)
  }
  for (const invalid of [null, '', 'unknown']) {
    const h=harness()
    h.reply=()=>JSON.stringify({...h.ack(),owner:invalid})
    await assert.rejects(h.send('hello'),/mismatched response/)
  }
  for (const diff of [{kind:'native'},{nativeClass:'android.webkit.WebView'}]) {
    const h=harness()
    h.reply=()=>JSON.stringify({...h.ack(),...diff})
    await assert.rejects(h.send('hello'),/Wrong Android surface/)
  }
})

test('a delayed response cannot pass the deadline or overwrite an active operation',async()=>{
  const h=harness()
  await h.send('hello')
  h.reply=()=>{h.now+=25000; return JSON.stringify(h.ack())}
  const pending=h.send('inspect')
  const overlap=h.send('open')
  // Observe both completions before asserting. A timeout on the second
  // command must not count as rejection before it reached the mailbox.
  const [first,second]=await Promise.allSettled([pending,overlap])
  assert.equal(h.writes,2,'Overlapping operation reached the Android mailbox')
  assert.equal(h.requested.op,'inspect')
  assert.equal(second.status,'rejected')
  assert.equal(second.reason.message,'Overlapping Android operations')
  assert.equal(first.status,'rejected')
  assert.equal(first.reason.message,'Android inspect timed out at document (command 2, polls 1)')
  h.reply=()=>{h.now+=24999; return JSON.stringify(h.ack())}
  const result=await h.send('inspect')
  assert.equal(result.id,3)
})

test('report the last matching stage without exposing any page data or ADB errors',async()=>{
  for(const [stage,marker] of [
    ['unclaimed',()=> ''],['stale',h=>JSON.stringify({...h.ack(),id:1,stage:'reply'})],
    ['stale',h=>JSON.stringify({...h.ack(),owner:other,stage:'main'})],
    ['unknown',h=>JSON.stringify({...h.ack(),stage:secret})],['unavailable',()=>secret],
    ['main',h=>JSON.stringify({...h.ack(),stage:'main',raw:secret})]
  ]){
    const h=harness()
    await h.send('hello')
    h.marker=()=>marker(h)
    h.reply=()=>{if(h.reads===2) return ''; throw new Error(secret)}
    await assert.rejects(h.send('edit',{value:secret}),error=>{
      assert.match(error.message,new RegExp('edit read failed at '+stage+' .*polls 2'))
      assert(!error.message.includes(secret))
      return true
    })
    assert.equal(h.writes,2)
    assert.equal(h.reads,3)
  }
})

test('malformed, late and native error responses fail without echoing their contents',async()=>{
  for(const [raw,pattern] of [
    [()=>'{'+secret,/^Malformed Android response$/],
    [h=>JSON.stringify({...h.ack(),error:secret,line:secret}),/Android inspect failed error at \?/],
    [h=>JSON.stringify({...h.ack(),error:'IllegalStateException',line:52}),/IllegalStateException at 52/],
    [h=>{ h.now=25000; return '' },/inspect timed out at document/]
  ]){
    const h=harness()
    await h.send('hello')
    h.reply=()=>raw(h)
    await assert.rejects(h.send('inspect'),error=>{
      assert.match(error.message,pattern)
      assert(!error.message.includes(secret))
      return true
    })
  }
})
