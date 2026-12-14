import assert from 'node:assert/strict'
import test from 'node:test'
import { add, submitted, totals, hydration, verifyAction } from './accounting.mjs'

const cost = updates => ({
  allocations:3,allocatedBytes:100,reallocations:1,nodeCopies:2,bindingCalls:3,layoutVisits:4,
  flushes:0,mounts:0,acknowledgements:0,layoutPasses:0,recomputedInputs:0,
  stylePasses:0,fullStylePasses:0,matchedElements:0,...updates
})
const request = () => cost({flushes:1,mounts:1,acknowledgements:1})
const mount = () => ({
  revision:1,ops:4,opsHash:'d'.repeat(64),created:['box','text'],creations:2,
  cost:request(),idle:cost({flushes:1}),wireBytes:102
})
function reject(fn,message) {
  let reason
  try { fn() } catch (error) {
    if (!(error instanceof assert.AssertionError)) throw error
    reason={code:error.code,message:error.message}
  }
  // Failing on a later counter cannot prove the original field was validated.
  assert.deepEqual(reason,{code:'ERR_ASSERTION',message})
}
const max = Number.MAX_SAFE_INTEGER

test('engine costs preserve exact sums through the last safe integer',()=>{
  const target = totals()
  target.allocatedBytes = max-100
  add(cost(),target)
  assert.equal(target.allocatedBytes,max)
  reject(()=>add(cost(),target),'counter overflow: allocatedBytes')
  reject(()=>add(cost({allocatedBytes:1.5}),null),'allocatedBytes')
  reject(()=>add(cost({nodeCopies:-1}),null),'nodeCopies')
  reject(()=>add(cost({nodeCopies:max+1}),null),'nodeCopies')
  add(cost({allocatedBytes:max}),null)
})

test('engine mounts count both submissions and idle passes, excluding the warmup',()=>{
  const target = totals()
  const b = mount()
  submitted(b,null)
  submitted(b,target)
  const initial = cost()
  for (const k of ['layoutPasses','recomputedInputs','stylePasses','fullStylePasses','matchedElements']) {
    delete initial[k]
  }
  add(initial,target,true)
  assert.equal(target.nodeCopies,6)
  assert.equal(target.bindingCalls,9)
  assert.equal(target.flushes,2)
  assert.equal(target.mounts,1)
  assert.equal(target.acknowledgements,1)
  assert.equal(target.wireBytes,102)
  reject(()=>add(initial,null),'layoutPasses')
  target.wireBytes = max-101
  reject(()=>submitted(b,target),'counter overflow: wireBytes')
})

test('engine creations require an ordered list of actual view kinds',()=>{
  const b = mount()
  submitted(b,null)
  // With zero creations the length and iteration of an empty string
  // agree with an empty array. Only the container check distinguishes them.
  const empty = {...b,creations:0,created:[]}
  submitted(empty,null)
  reject(()=>submitted({...empty,created:''},null),'created views must be an array')
  for (const created of [{length:2},'ab',null]) {
    reject(()=>submitted({...b,created},null),'created views must be an array')
  }
  for (const created of [['box','video'],['unknown','text'],['text',null]]) {
    reject(()=>submitted({...b,created},null),'unknown created view')
  }
  assert.throws(()=>submitted({...b,opsHash:[b.opsHash]},null),{code:'ERR_ASSERTION'})
  assert.throws(()=>submitted({...b,creations:1},null),{code:'ERR_ASSERTION'})
})

test('engine hydration requires actual encoded bytes even in warmups',()=>{
  const h = {cost:cost(),submission:request(),wireBytes:33}
  const target = totals()
  assert.equal(hydration(h,target),1)
  assert.equal(target.wireBytes,33)
  assert.equal(target.bindingCalls,6)
  for (const wireBytes of [null,32,33.5,'33',max+1]) {
    reject(()=>hydration({...h,wireBytes},null),'invalid encoded mount size')
  }
  reject(()=>hydration({...h,wireBytes:max},target),'counter overflow: wireBytes')
})

test('engine hydration without a mount has no acknowledgement or payload',()=>{
  const h = {cost:cost(),submission:cost({flushes:1}),wireBytes:null}
  const target = totals()
  assert.equal(hydration(h,target),0)
  assert.equal(target.wireBytes,0)
  assert.equal(target.flushes,1)
  for (const wireBytes of [0,33,undefined]) {
    reject(()=>hydration({...h,wireBytes},null),'unexpected hydration payload')
  }
  for (const [mounts,acknowledgements] of [[0,1],[1,0]]) {
    const submission = cost({flushes:1,mounts,acknowledgements})
    reject(()=>hydration({...h,submission},null),'hydration acknowledgement')
  }
})

const committed = {width:176,label:'Count 1'}
const tap = {id:17,text:'Count 1',frame:{x:-2,y:-1,width:176,height:52}}

test('engine taps preserve a positive view identity even when both records omit it',()=>{
  verifyAction(tap,17,committed)
  for (const id of [undefined,null,'17',17.5,-1,0,max+1]) {
    reject(()=>verifyAction({...tap,id},id,committed),'invalid action id')
  }
  reject(()=>verifyAction(tap,18,committed),'action id changed')
})

test('engine taps require finite geometry and a nonempty frame',()=>{
  const check = (changes,commit=committed)=>verifyAction({...tap,frame:{...tap.frame,...changes}},17,commit)
  check({})
  for (const patch of [{x:'5'},{y:NaN},{width:Infinity},{height:undefined},{height:Infinity}]) {
    reject(()=>check(patch),'invalid action geometry')
  }
  reject(()=>check({width:0},{...committed,width:0}),'empty action frame')
  reject(()=>check({height:0}),'empty action frame')
  reject(()=>check({height:-1}),'empty action frame')
  assert.throws(()=>check({width:177}),{code:'ERR_ASSERTION'})
  assert.throws(()=>verifyAction({...tap,text:'Count 2'},17,committed),{code:'ERR_ASSERTION'})
})
