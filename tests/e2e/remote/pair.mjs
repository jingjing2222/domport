import assert from 'node:assert/strict'
import { mkdirSync,writeFileSync } from 'node:fs'
import { isAbsolute,join } from 'node:path'
import { parseArgs } from 'node:util'
import { artifact,digest,fullStages } from '../../harness/evidence.mjs'
import { verifyOrigins } from './origins.mjs'

const {values:settings}=parseArgs({options:Object.fromEntries(
  ['sha','stage','ios','android','out'].map(k=>[k,{type:'string'}]))})
const {stage,sha,out}=settings
assert(fullStages.includes(stage) || stage==='integration')
assert(isAbsolute(out))
const reports={}
let routes
for (const platform of ['ios','android']) {
  const dir=settings[platform]
  assert(isAbsolute(dir))
  const result=JSON.parse(artifact(dir,'result.json'))
  assert.deepEqual(result,{sha,stage,platform,status:'PASS',evidence:'observations.json',smoke:false})
  const bytes=artifact(dir,result.evidence)
  const observed=JSON.parse(bytes)
  assert.equal(observed.smoke,false)
  const actual=verifyOrigins({stage,sha,out:dir,paired:true,platform},observed)
  assert.deepEqual(observed.endpoints,actual)
  if (routes) assert.deepEqual(actual,routes)
  else routes=actual
  reports[platform]={sha256:digest(bytes),device:observed.device,osBuild:observed.osBuild}
}
mkdirSync(out)
writeFileSync(join(out,'pair.json'),JSON.stringify({sha,stage,status:'PASS',reports,routes})+'\n',{flag:'wx'})
console.log('PASS',sha,stage,'12 literal URLs on UIKit, Android View and both React Native hosts')
