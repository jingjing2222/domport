import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { closeSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { commonBundle, compare, inspect, json } from './audit.mjs'
import { digest, validateProof } from '../../harness/evidence.mjs'

process.chdir(fileURLToPath(new URL('../../../',import.meta.url)))
const {values} = parseArgs({options:Object.fromEntries(
  ['platform','stage','sha','out','ios','android','head','base'].map(k => [k,{type:'string'}]))})
const {platform,stage,sha,out,ios,android} = values
const git = (...args) => execFileSync('git',args,{encoding:'utf8'}).trim()
const save = (path,data) => writeFileSync(path,JSON.stringify(data,null,2)+'\n',{flag:'wx'})
const file = name => join(out,name)
const ref = path => ({path,sha256:digest(readFileSync(file(path)))})
assert.match(sha,/^[0-9a-f]{40}$/)
assert.equal(sha,git('rev-parse','HEAD'))
assert.equal(git('status','--porcelain','--untracked-files=no'),'')
assert.ok(isAbsolute(out))
mkdirSync(dirname(out),{recursive:true})

function execute(log,...args) {
  const fd = openSync(file(log),'a')
  try {
    writeFileSync(fd,JSON.stringify(['node',...args])+'\n')
    execFileSync(process.execPath,args,{stdio:['ignore',fd,fd]})
  } finally { closeSync(fd) }
}

if (ios || android) {
  assert.ok(isAbsolute(ios) && isAbsolute(android))
  const summary = compare({ios,android},sha,await commonBundle())
  save(out,summary)
  console.log('Paired native dispatch and reciprocal unavailability verified',sha,summary.bundle)
} else {
  assert.ok(['ios','android'].includes(platform))
  assert.ok(['integration','w13','candidate','main'].includes(stage))
  mkdirSync(out)
  try {
    const identity = {platform,stage,sha,check:'extensions'}
    execute('preflight.log','contracts/codegen/main.mjs','native','--check')
    execute('preflight.log','--test','tests/codegen/native/client.test.mjs','tests/bundle/build.test.mjs')
    const app = await commonBundle()
    const runner = platform === 'ios' ? 'ios/ExtensionTests' : 'android/extensionTests'
    execute('execution.log','platforms/'+runner+'/run.mjs',
      '--stage',stage,'--platform',platform,'--sha',sha,'--out',file('native'))
    const audit = inspect(file('native'),identity,app)
    save(file('audit.json'),audit)
    // P06 resolves evidence relative to the outer result. Keep all original
    // files and hashes intact, including the complete host proof.
    const proof = JSON.parse(readFileSync(file('native/proof.json'),'utf8'),(_key,value) =>
      value?.sha256 && value.path ? {...value,path:'native/'+value.path} : value)
    proof.audit = ref('audit.json')
    proof.preflight = ref('preflight.log')
    proof.hostProof = ref('native/proof.json')
    proof.command = ['node','tests/e2e/extensions/run.mjs',...process.argv.slice(2)].join(' ')
    save(file('proof.json'),proof)
    validateProof(out,json(file('proof.json')),identity)
    assert.equal(git('status','--porcelain','--untracked-files=no'),'')
    save(file('result.json'),{sha,status:'PASS',evidence:'proof.json'})
    console.log(platform,sha,Object.keys(audit.cases).length,'scenarios',audit.rejected.length,'negative traces rejected')
  } catch(error) {
    writeFileSync(file('failure.log'),error.stack+'\n')
    save(file('result.json'),{sha,status:'FAIL',evidence:'failure.log'})
    throw error
  }
}
