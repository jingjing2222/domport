import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { json, logged } from './files.mjs'
import { compare, record, replay } from './verify.mjs'

const root=fileURLToPath(new URL('../../../',import.meta.url))
process.chdir(root)
const {values}=parseArgs({options:Object.fromEntries(
  ['platform','stage','sha','out','ios','android','head','base'].map(k=>[k,{type:'string'}]))})
const {platform,stage,sha,out,ios,android}=values
const git=(...args)=>execFileSync('git',args,{encoding:'utf8'}).trim()
assert.match(sha,/^[0-9a-f]{40}$/)
assert.equal(sha,git('rev-parse','HEAD'))
assert.equal(git('status','--porcelain','--untracked-files=no'),'')
assert.ok(isAbsolute(out))
mkdirSync(dirname(out),{recursive:true})
if(ios||android) {
  assert.ok(isAbsolute(ios) && isAbsolute(android))
  const result=compare(ios,android,sha)
  writeFileSync(out,JSON.stringify(result,null,2)+'\n',{flag:'wx'})
  console.log('Matched input, transactions, native geometry and color',result.results.map(p=>p.pixels))
} else {
  assert.ok(['ios','android'].includes(platform))
  assert.ok(['integration','w13','candidate','main'].includes(stage))
  mkdirSync(out)
  try {
    const args=['tests/e2e/render/'+platform+'.mjs','--stage',stage,'--platform',platform,'--sha',sha,'--out',join(out,'native')]
    logged(join(out,'execution.log'),process.execPath,args)
    const result=record(out,{platform,stage,sha},['node',...args].join(' '))
    json(join(out,'result.json'),result)
    replay(out,{platform,stage,sha})
    console.log(platform,sha,result)
  } catch(error) {
    writeFileSync(join(out,'failure.log'),error.stack+'\n')
    json(join(out,'result.json'),{sha,status:'FAIL',evidence:'failure.log'})
    throw error
  }
}
