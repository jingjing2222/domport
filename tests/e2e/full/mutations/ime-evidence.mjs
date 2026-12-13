import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const digest = bytes => createHash('sha256').update(bytes).digest('hex')
const hash = /^[a-f0-9]{64}$/

// The only expected failure point is the same-field reconnection while
// composing 닭. Exclude a build error, app exit, bad selector or late tap.
export function verifyRollover(dir, sha, fixture) {
  const data = name => readFileSync(join(dir,name))
  const json = name => JSON.parse(data(name+'.json'))
  const trace=json('ime'), result=json('result'), build=json('build')
  assert.equal(build.sha,sha)
  assert.equal(build.fixture,fixture)
  assert.match(build.apk,hash)
  assert(build.code.length && build.code[0][0]==='classes.dex')
  assert.equal(new Set(build.code.map(([name])=>name)).size,build.code.length)
  for (const [name,value] of build.code) {
    assert.match(name,/^classes\d*\.dex$/)
    assert.match(value,hash)
  }
  assert.match(data('build.log').toString(),/BUILD SUCCESSFUL/)
  assert.equal(result.sha,sha)
  assert.equal(trace.sha,sha)
  assert.equal(trace.digest,fixture)
  assert.equal(trace.automated,true)
  assert.equal(trace.same,true)
  assert.equal(trace.generation,1)
  assert.equal(trace.baseline.length,17)
  const failed=result.status==='FAIL'
  assert.equal(result.status,failed?'FAIL':'PASS')
  assert.equal(trace.phase,failed?'Failed':'Finished')
  assert.equal(trace.error,failed?'operation rejected at 11':'')
  assert.equal(trace.hosted.length, failed?12:17)
  assert.deepEqual(trace.hosted,trace.baseline.slice(0,trace.hosted.length))
  if (!failed) {
    const obs=json('observations')
    assert.equal(obs.apkSha256,build.apk)
    assert.equal(obs.sha,sha)
    assert.equal(obs.baselineSteps,17)
  }
  const actual=trace.rollover
  assert.equal(actual.opened,true)
  assert.equal(actual.active,true)
  assert(Number.isSafeInteger(actual.before.submitted) && actual.before.submitted>0)
  const state={value:'한가ab👩🏽‍💻닭',selection:[12,12],marked:[11,12],submitted:actual.before.submitted}
  assert.deepEqual(actual.before,state)
  assert.equal(actual.retired.length,4)
  assert(actual.retired.every(v=>typeof v==='boolean'))
  assert(Array.isArray(actual.after.marked) && Array.isArray(actual.after.selection))
  const expected={before:state,after:state,opened:true,active:true,current:'닭',retired:[false,false,false,false]}
  const record = {sha,apk:build.apk,code:digest(JSON.stringify(build.code)),trace:digest(data('ime.json')),
    device:digest(data('emulator.json')),build:digest(data('build.log'))}
  return {failed,actual,expected,record}
}
