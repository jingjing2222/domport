import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { closeSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { digest } from '../../harness/evidence.mjs'

process.chdir(fileURLToPath(new URL('../../../',import.meta.url)))
const {values}=parseArgs({ options:Object.fromEntries(['stage','platform','sha','out','base','head'].map(k=>[k,{type:'string'}])) })
const {stage,platform,sha,out}=values
const git=(...args)=>execFileSync('git',args,{encoding:'utf8'}).trim()
assert(['integration','w13','candidate','main'].includes(stage))
assert(['android','ios'].includes(platform))
assert.equal(sha,git('rev-parse','HEAD'))
assert.equal(git('status','--porcelain','--untracked-files=no'),'')
assert(isAbsolute(out))
mkdirSync(out)
const json=(path,data)=>writeFileSync(join(out,path),JSON.stringify(data,null,2)+'\n',{flag:'wx'})
const read=path=>readFileSync(join(out,path))
const run=(exe,args,file)=>{
  const fd=openSync(join(out,file),'wx')
  try {
    const result=spawnSync(exe,args,{stdio:['ignore',fd,fd]})
    if(result.error)throw result.error
    if(result.status!==0)process.stderr.write(read(file).toString().slice(-3000))
    assert.equal(result.status,0,'Failed '+exe+' '+args.join(' '))
  } finally { closeSync(fd) }
}
let status='FAIL',evidence='failure.log'
try {
  run('cargo',['test','--locked','-p','domport-runtime','--test','app-source','--','--nocapture'],'parity.log')
  const log=read('parity.log').toString()
  for(const match of ['signed buffer quota before verification and subsequent recovery',
    'bundled entry and ordered lifecycle','exact lease, dynamic GET and POST',
    'pinned nested document and child without grants','dynamic inline frame uses its inherited base without a package lease',
    'child GET form and its response use the network at a signed URL',
    'ordinary URL DOM and script parity',
    'first URL supersedes pending app, older fragment preserves app opening',
    'installed reload retains the selected entry, lease and forward state',
    'cancel, replacement, disposal and signing key rotation'])assert(log.includes('PASS '+match),match)
  assert.match(log,/test result: ok\. [1-9]\d* passed; 0 failed; 0 ignored;/)
  const args=['tests/ota/source/hosts/run.mjs']
  for(const [key,value] of Object.entries({...values,out:join(out,'native')}))args.push('--'+key,value)
  run(process.execPath,args,'native.log')
  const result=JSON.parse(read('native/result.json'))
  assert.deepEqual(result,{sha,status:'PASS',evidence:'observations.json'})
  assert.equal(sha,git('rev-parse','HEAD'))
  assert.equal(git('status','--porcelain','--untracked-files=no'),'')
  const inputs=['parity.log','native/trace.json','native/requests.json','native/observations.json']
  json('observations.json',{sha,stage,platform,native:JSON.parse(read('native/observations.json')),
    files:Object.fromEntries(inputs.map(file=>[file,digest(read(file))]))})
  status='PASS'
  evidence='observations.json'
  console.log('O04 app entry and source parity passed',sha,platform)
} catch(error) {
  writeFileSync(join(out,'failure.log'),String(error.stack??error),{flag:'wx'})
  throw error
} finally { json('result.json',{sha,status,evidence}) }
