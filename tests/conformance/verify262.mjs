import assert from 'node:assert/strict'
import { digest, standards } from '../harness/evidence.mjs'

// Count one host completion check per executed variant. The unmodified
// Test262 harness performs its own assertions, which are not instrumented.
export function verify262(bytes, suite, {sha,platform,arch}) {
  const pin=standards.test262
  assert.equal(suite.suite,'test262')
  assert.equal(suite.commit,pin.commit)
  assert.equal(suite.tree,pin.tree)
  assert.equal(suite.cases.length,pin.mandatoryVariants)
  assert.equal(new Set(suite.cases.map(test=>test.path+'#'+test.variant)).size,pin.mandatoryVariants)
  assert.deepEqual([...new Set(suite.cases.map(test=>test.path))].sort(),[...pin.mandatory].sort())
  const rows=bytes.toString().trimEnd().split(/\r?\n/).map(line=>JSON.parse(line))
  assert.equal(rows.length,pin.mandatoryVariants,'Test262 execution count')
  const files=Object.create(null)
  let previous=0n
  for(const [index,row] of rows.entries()) {
    const test=suite.cases[index]
    const expected=test.negative?'negative-phase-and-constructor':
      test.async?'single-async-completion':'normal-completion'
    for(const [key,value] of Object.entries({suite:'test262',sha,os:platform,arch,
      surfaceId:String(index+1),generation:'1',commit:pin.commit,tree:pin.tree,
      path:test.path,variant:test.variant,hash:digest(suite.texts[test.path]),
      status:'PASS',completion:expected,reason:null})) {
      assert.equal(row[key],value,test.path+' '+test.variant+' '+key+' '+(row.reason??''))
    }
    assert.equal(row.hash,suite.hashes[row.path])
    assert(Number.isSafeInteger(row.durationUs)&&row.durationUs>=0)
    assert.match(row.monotonicNs,/^[1-9][0-9]*$/)
    assert(BigInt(row.monotonicNs)>previous,'Test262 observation order')
    previous=BigInt(row.monotonicNs)
    for(const key of ['fallback','mock','skipped','timedOut','flaky','provisional'])assert(!row[key],key)
    const variants=files[row.path]??=[]
    variants.push({id:row.variant,status:row.status,assertions:1,completion:row.completion,
      sourceSHA256:row.hash,durationUs:row.durationUs})
  }
  return {commit:pin.commit,tree:pin.tree,inventoryPaths:pin.inventoryPaths,
    inventorySHA256:pin.inventorySHA256,files,assertions:rows.length,
    unsupported:[],exclusions:[],rawSHA256:digest(bytes),scope:'pinned mandatory variants'}
}
