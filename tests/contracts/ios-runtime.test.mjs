import assert from 'node:assert/strict'
import test from 'node:test'
import { hasPinnedSimulator } from '../harness/environment.mjs'
import { runners } from '../harness/evidence.mjs'

const pin=runners.ios.simulator
const ready={isAvailable:true,version:pin.os,buildversion:pin.build}
const list=(...runtimes)=>JSON.stringify({runtimes})

test('a cold CoreSimulator can return an empty inventory before the pinned runtime appears',()=>{
  for (const first of ['',list(),list({...ready,isAvailable:false})]) {
    const attempts=[first,list(ready)]
    assert.equal(hasPinnedSimulator(()=>attempts.shift()),true)
    assert.equal(attempts.length,0)
  }
  let calls=0
  assert(hasPinnedSimulator(()=>{calls++;return list(ready)}))
  assert.equal(calls,1)
})

test('neither a missing runtime nor two partial matches establish the pinned iOS build',()=>{
  const wrong=[{...ready,version:'0.0'},{...ready,buildversion:'other'},{...ready,isAvailable:false}]
  for (const raw of ['',list(),list(...wrong)]) {
    let calls=0
    assert.equal(hasPinnedSimulator(()=>{calls++;return raw}),false)
    assert.equal(calls,2)
  }
})
