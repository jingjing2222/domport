import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { parseArgs } from 'node:util'
import { originPlan,verifyOrigins } from './origins.mjs'
import { imageControls } from './images.mjs'
import { orderControls } from './order.mjs'
import { withHosts } from './devices.mjs'
import { frameworks,plainControls,scrollControl } from './independent.mjs'
import { runSite } from '../wordpress/suite.mjs'
import { recordFailure } from '../wordpress/diagnostics.mjs'
import { cases } from '../../sites/wordpress/site.mjs'
import { artifact,digest,matrix,validateProof } from '../../harness/evidence.mjs'

const { values: settings } = parseArgs({options:{
  ...Object.fromEntries(['stage','sha','platform','out','base','head'].map(k=>[k,{type:'string'}])),
  paired:{type:'boolean'}
}})
const {stage,platform,sha,out} = settings
const git = (...args) => execFileSync('git',args,{encoding:'utf8'}).trim()
function checkHead() {
  assert.equal(git('rev-parse','HEAD'),sha)
  assert.equal(git('status','--porcelain','--untracked-files=no'),'')
}
checkHead()
assert(stage && /^[a-z0-9-]+$/.test(stage))
assert(isAbsolute(out) && !existsSync(out),'Expected a fresh absolute result directory')
assert(['ios','android'].includes(platform))
assert.deepEqual(cases,matrix.wordpressCases)
settings.origins = originPlan(settings)
mkdirSync(out,{recursive:true})
const save = (name,value) => writeFileSync(join(out,name),JSON.stringify(value)+'\n',{flag:'wx'})
const evidence = 'observations.json'
let activeSite = null
const observations = await withHosts(settings,async devices=>{
  assert.deepEqual(devices.map(d=>d.kind),['native','rn'])
  const smoke = devices.some(d=>d.smoke)
  assert(!smoke || stage==='integration')
  const plain = await plainControls(settings,devices)
  const scroll = platform === "android" ? await scrollControl(settings,devices) : null
  const counters = await frameworks(settings,devices)
  assert.equal(plain.length,2)
  assert.equal(new Set(plain.map(r=>r.url)).size,1)
  assert.equal(counters.length,8)
  assert.equal(new Set(counters.map(r=>r.url)).size,4)
  const images = await imageControls(settings,devices[0])
  const order = await orderControls(settings,devices[0])
  const wordpress = []
  for (const key of cases) {
    activeSite = key
    const rows = await runSite(settings,key,devices)
    for (const {proof:ref,mode,adapter} of rows) {
      const bytes = artifact(out,ref.path)
      assert.equal(digest(bytes),ref.sha256)
      const proof = JSON.parse(bytes)
      assert.equal(proof.adapter,adapter)
      validateProof(out,proof,{sha,stage,platform,case:key,mode,check:'wordpress'})
    }
    assert.equal(new Set(rows.map(r=>r.adapter+'/'+r.mode)).size,4)
    wordpress.push(...rows)
    save(key+'.json',rows)
    activeSite = null
    console.log('PASS',platform,key,rows.length,'verified native and RN proofs')
  }
  assert.equal(wordpress.length,24)
  assert.equal(wordpress.reduce((n,row)=>n+row.frames,0),696)
  return {sha,stage,platform,smoke,device:devices[0].device,osBuild:devices[0].osBuild,
    reactNative:JSON.parse(readFileSync(join(out,platform+'-rn.json'))),plain,scroll,counters,images,order,wordpress}
}).catch(error=>{
  recordFailure(settings,activeSite,error)
  throw error
})
checkHead()
if (settings.origins) observations.endpoints = verifyOrigins(settings,observations)
save(evidence,observations)
save('result.json',{sha,status:'PASS',stage,platform,evidence,smoke:observations.smoke})
console.log('PASS',sha,platform,observations.smoke?'hosted integration smoke':'pinned simulator or AVD',
  '11 URL loading probes, 10 rejected traces, 24 WordPress proofs, 696 snapshots, 8 framework loads, 2 multi-page and streaming flows')
