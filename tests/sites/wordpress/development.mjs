import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync,mkdirSync,writeFileSync } from 'node:fs'
import { isAbsolute,join } from 'node:path'
import { parseArgs } from 'node:util'

// Development probes have separate entrypoints and deliberately different
// roles. A hosted job cannot promote them into candidate or release evidence.
export async function development(id,probe) {
  const {values}=parseArgs({options:Object.fromEntries(
    ['stage','platform','sha','out','base','head'].map(name=>[name,{type:'string'}]))})
  const {stage,platform,sha,out}=values
  assert.equal(stage,'integration')
  assert(['ios','android'].includes(platform))
  assert(isAbsolute(out) && !existsSync(out))
  const git=(...args)=>execFileSync('git',args,{encoding:'utf8'}).trim()
  const clean=()=>{
    assert.equal(git('rev-parse','HEAD'),sha)
    assert.equal(git('status','--porcelain','--untracked-files=no'),'')
  }
  clean()
  mkdirSync(out,{recursive:true,mode:0o700})
  const save=(path,data)=>writeFileSync(join(out,path),JSON.stringify(data)+'\n',{flag:'wx',mode:0o600})
  const scope={stage,platform,sha,role:'development-'+id,smoke:true,acceptance:false}
  try {
    const data=await probe(values)
    clean()
    const evidence='development.json'
    save(evidence,{...data,...scope})
    save('result.json',{...scope,status:'PASS',evidence})
    console.log('PASS development probe',id,platform,sha)
  } catch(error) {
    // Browser logs, exceptions and URLs can include private fixture nonces.
    const frame=String(error.stack).split('\n').map(line=>
      line.match(/\/[a-zA-Z-]+\.mjs:\d+:\d+/)?.[0]).find(Boolean)
    const failure={...scope,status:'FAIL',error:error.code ?? error.name,frame}
    save('result.json',failure)
    console.error(JSON.stringify(failure))
    process.exitCode=1
  }
}
