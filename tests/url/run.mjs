import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {isAbsolute,join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {existsSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs'
import {parseArgs} from 'node:util'
import {reference} from './reference.mjs'

const {values:{stage,platform,sha,out,head,base}}=parseArgs({
  options:Object.fromEntries(['stage','platform','sha','out','head','base'].map(k=>[k,{type:'string'}]))
})
process.chdir(fileURLToPath(new URL('../../',import.meta.url)))
const git=(...args)=>execFileSync('git',args,{encoding:'utf8'}).trim()
const clean=()=>{
  assert.equal(git('rev-parse','HEAD'),sha)
  assert.equal(git('status','--porcelain'),'')
}
clean()
assert(['ios','android'].includes(platform))
assert(['integration','w13','candidate','main'].includes(stage))
assert(isAbsolute(out)&&!existsSync(out))
mkdirSync(out,{recursive:true})
const read=path=>JSON.parse(readFileSync(join(out,path)))
const write=(path,v)=>writeFileSync(join(out,path),JSON.stringify(v,null,2)+'\n',{flag:'wx'})
let status='FAIL'
try{
  const path=join(out,'quickjs.json')
  execFileSync('cargo',['test','--locked','-p','domport-runtime','--test','url-navigation','--','--nocapture'],
    {stdio:'inherit',env:{...process.env,DOMPORT_URL_TRACE:path}})
  const trace=read('quickjs.json')
  assert.equal(trace.length,8)
  for(const [,observation] of trace){
    assert.equal(observation.grantVisible,false)
    assert.equal(observation.sessionVisible,false)
  }
  // The pinned browser executables run on the ARM64 macOS lane. Both
  // hosts must also reproduce the same runtime exercise on their own base.
  const versions={}
  if(platform==='ios'){
    const browsers=await reference(out,trace)
    for(const key of Object.keys(browsers))versions[key]=read(key+'.json').version
  }
  const args=['tests/url/hosts/run.mjs','--stage',stage,'--platform',platform,'--sha',sha,'--out',join(out,'host')]
  if(base)args.push('--base',base)
  if(head)args.push('--head',head)
  execFileSync(process.execPath,args,{stdio:'inherit'})
  const host=read('host/result.json')
  assert.equal(host.status,'PASS')
  assert.equal(host.sha,sha)
  assert.equal(host.evidence,'observations.json')
  clean()
  write('navigation.json',{stage,platform,sha,trace,versions,host:read('host/observations.json')})
  status='PASS'
}catch(error){
  writeFileSync(join(out,'failure.log'),String(error.stack??error),{flag:'wx'})
  throw error
}finally{
  write('result.json',{status,sha,stage,platform,evidence:status==='PASS'?'navigation.json':'failure.log'})
}
