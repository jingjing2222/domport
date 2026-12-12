import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { closeSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { digest, fullStages } from '../harness/evidence.mjs'
import { target } from './target.mjs'
import { pack262 } from './pack.mjs'
import { verifyInventory } from './inventory.mjs'
import { verify262 } from './verify262.mjs'

process.chdir(fileURLToPath(new URL('../../',import.meta.url)))
const {values:{platform,stage,sha,out,sources,offline,physical}}=parseArgs({options:{
  ...Object.fromEntries(['platform','stage','sha','out','sources'].map(key=>[key,{type:'string'}])),
  offline:{type:'boolean',default:false},physical:{type:'boolean',default:false}
}})
const cmd=(exe,...args)=>execFileSync(exe,args,{encoding:'utf8',timeout:90000,maxBuffer:16<<20}).trim()
const git=(...args)=>cmd('git',...args)
const checkout=()=>{
  assert.equal(git('rev-parse','HEAD'),sha,'Test262 checkout moved')
  assert.equal(git('status','--porcelain'),'','Dirty standards checkout')
}
assert(['ios','android'].includes(platform))
assert(['integration',...fullStages].includes(stage))
assert(!physical||platform==='android','This command runs iOS standards on the pinned simulator')
assert(isAbsolute(out)&&isAbsolute(sources))
checkout()
mkdirSync(out)
const path=name=>join(out,name)
const write=(name,data)=>writeFileSync(path(name),data,{flag:'wx'})
const read=name=>readFileSync(path(name))
const log=openSync(path('run.log'),'wx')
const emit=record=>writeFileSync(log,JSON.stringify(record)+'\n')
const serial=physical?process.env.DOMPORT_ANDROID_DEVICE:process.env.ANDROID_SERIAL
const sim=process.env.DOMPORT_SIMULATOR
const adb=(...args)=>cmd('adb','-s',serial,...args)
const release=stage!=='integration'
const summary={sha,platform,stage,physical,suite:'test262',status:'FAIL',evidence:'run.log',
  runner:process.env.RUNNER??process.platform+'-'+process.arch,profile:release?'release':'debug'}
try {
  Object.assign(summary,target({platform,stage,physical,serial,sim}))
  const suite=pack262(sources,offline)
  const archive=JSON.stringify(suite)
  write('inputs.json',archive)
  Object.assign(summary,{commit:suite.commit,tree:suite.tree,inputSHA256:verifyInventory('test262',archive)})
  const args=['build','--locked','-p','domport-runtime','--features','conformance',
    '--example','conformance','--target',summary.target,...(release?['--release']:[])]
  emit({command:['cargo',...args],...summary})
  execFileSync('cargo',args,{stdio:['ignore',log,log],timeout:1800000})
  const binary=resolve(process.env.CARGO_TARGET_DIR??'target',summary.target,summary.profile,'examples','conformance')
  summary.binarySHA256=digest(readFileSync(binary))
  checkout()
  const run=(exe,args)=>{
    const result=spawnSync(exe,args,{timeout:480000,maxBuffer:32<<20})
    write('results.jsonl',result.stdout??Buffer.alloc(0))
    writeFileSync(log,result.stderr??Buffer.alloc(0))
    if(result.error)throw result.error
    assert.equal(result.status,0,'Test262 runtime exited unsuccessfully')
  }
  if(platform==='ios'){
    run('xcrun',['simctl','spawn',sim,binary,path('inputs.json'),sha])
  }else{
    const dir='/data/local/tmp/domport-test262-'+randomBytes(12).toString('hex')
    adb('shell','mkdir','-m','700',dir)
    try{
      adb('push',binary,path('inputs.json'),dir+'/')
      adb('shell','chmod','700',dir+'/conformance')
      for(const [name,hash] of [['conformance',summary.binarySHA256],['inputs.json',summary.inputSHA256]]){
        assert.equal(adb('shell','sha256sum',dir+'/'+name).split(/\s/)[0],hash)
      }
      run('adb',['-s',serial,'shell',dir+'/conformance',dir+'/inputs.json',sha])
    }finally{ adb('shell','rm','-rf',dir) }
  }
  checkout()
  const bytes=read('results.jsonl')
  const details=verify262(bytes,suite,summary)
  write('variants.json',JSON.stringify(details,null,2)+'\n')
  Object.assign(summary,{status:'PASS',evidence:'results.jsonl',digest:digest(bytes),
    total:suite.cases.length,passed:details.assertions,failed:0,skipped:0,
    mandatoryFiles:Object.keys(details.files).length})
  emit(summary)
  console.log('Test262',platform,summary.device,summary.osBuild,summary.passed+'/'+summary.total,summary.sha)
}catch(error){
  writeFileSync(log,String(error.stack??error)+'\n')
  throw error
}finally{
  closeSync(log)
  write('result.json',JSON.stringify(summary,null,2)+'\n')
}
