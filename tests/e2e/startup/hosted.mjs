import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { parseArgs } from 'node:util'
import { plan } from '../../bench-startup/plan.mjs'
import { materialize } from '../../bench-startup/assets.mjs'
import { build as android } from '../../bench-startup/android/build.mjs'
import { build as ios } from '../../bench-startup/ios/build.mjs'
import { git } from '../../harness/log.mjs'

const {values}=parseArgs({options:Object.fromEntries(
  ['sha','stage','platform','out'].map(k=>[k,{type:'string'}]))})
const {sha,stage,platform,out}=values
assert.equal(stage,'integration')
assert.equal(git('rev-parse','HEAD'),sha)
assert.equal(git('status','--porcelain'),'')
assert(['ios','android'].includes(platform)&&isAbsolute(out))
mkdirSync(dirname(out),{recursive:true})
mkdirSync(out,{mode:0o700})
const receipt={sha,stage,platform,physical:false,smoke:true,acceptance:false}
const save=(path,value)=>writeFileSync(join(out,path),JSON.stringify(value,null,2)+'\n',{mode:0o600,flag:'wx'})
const work=mkdtempSync(join(tmpdir(),'domport-build-'))
try {
  // Exercise the signed package and live TLS loader on the build machine.
  // The injected presentation signal only verifies the update gate transition.
  const run=execFileSync('cargo',['test','--locked','-p','domport-ffi','--features','startup-probe',
    '--lib','startup_probe::host::every_startup_state_runs_through_the_real_loader','--',
    '--exact','--nocapture'],{encoding:'utf8',stdio:['ignore','pipe','inherit'],timeout:3600000})
  assert.match(run,/test result: ok\. 1 passed; 0 failed; 0 ignored/)
  assert.equal(run.split('\n').filter(line=>line.includes(' commits=')&&line.includes(' events=')).length,11)
  writeFileSync(join(out,'host.log'),run,{mode:0o600,flag:'wx'})
  const schedule=plan({...receipt})
  const assets=join(work,'assets')
  const payloads=await materialize(assets,schedule)
  const appId='dev.domport.startup.r'+randomBytes(16).toString('hex')
  const options={out,work,assets,sha,appId,schedule,physical:false}
  const {binary,archive}=platform==='ios'?ios(options):
    await android({...options,nonce:randomBytes(32).toString('hex')})
  assert.match(binary,/^[0-9a-f]{64}$/)
  assert.match(archive,/^[0-9a-f]{64}$/)
  assert.equal(git('rev-parse','HEAD'),sha)
  assert.equal(git('status','--porcelain'),'')
  save('build.json',{...receipt,binary,archive,payloads,release:true,hostLoaderCases:11,
    device:'NOT RUN',startupPerformance:'NOT RUN',platformExecution:'compile and link only'})
  save('result.json',{...receipt,status:'PASS',evidence:'build.json'})
} catch(error){
  save('failure.json',{...receipt,step:'Release harness build or signed loader check'})
  save('result.json',{...receipt,status:'FAIL',evidence:'failure.json'})
  throw error
} finally {
  rmSync(work,{recursive:true,force:true})
}
