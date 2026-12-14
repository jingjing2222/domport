import assert from 'node:assert/strict'
import { verifyInventory } from '../inventory.mjs'
import { execFileSync } from 'node:child_process'
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { fullStages } from '../../harness/evidence.mjs'
import { pins } from '../sources.mjs'
import { inputs, withServer, digest } from './server.mjs'
import { build, execute } from './mobile.mjs'
import { checkTransport, verifyWPT } from './verify.mjs'

process.chdir(fileURLToPath(new URL('../../../',import.meta.url)))
const {values:{platform, stage, sha, out, sources, offline, physical}} = parseArgs({options:{
  ...Object.fromEntries(['platform','stage','sha','out','sources'].map(key=>[key,{type:'string'}])),
  offline:{type:'boolean',default:false},physical:{type:'boolean',default:false}
}})
const git = (...args) => execFileSync('git',args,{encoding:'utf8'}).trim()
function checkout() {
  assert.equal(git('rev-parse','HEAD'),sha,'WPT checkout moved')
  assert.equal(git('status','--porcelain'),'','Dirty standards checkout')
}
assert(['ios','android'].includes(platform))
assert(['integration',...fullStages].includes(stage))
assert(isAbsolute(out) && isAbsolute(sources))
checkout()
mkdirSync(out)
const write = (name,value) => writeFileSync(join(out,name),JSON.stringify(value,null,2)+'\n',{flag:'wx'})
const read = name => readFileSync(join(out,name))
const log = openSync(join(out,'run.log'),'wx')
const work = mkdtempSync(join(tmpdir(),'domport-wpt-'))
const total = pins.wpt.mandatoryVariants
const summary = {
  sha,platform,stage,physical,suite:'wpt',status:'FAIL',evidence:'run.log',
  runner:process.env.RUNNER ?? process.platform+'-'+process.arch, profile:stage==='integration'&&!physical?'debug':'release',
  commit:pins.wpt.commit, tree:pins.wpt.tree, total, passed:0, failed:total, skipped:0
}
try {
  const input = inputs(sources, offline)
  const app = build(summary, log)
  checkout()
  const {manifest, exit} = await withServer(input, work, out, config=>execute(summary,app,config,out,log))
  checkout()
  const raw = read('results.jsonl')
  Object.assign(summary,{evidence:'results.jsonl',digest:digest(raw),inputSHA256:verifyInventory('wpt',read('inputs.json'))})
  const details = verifyWPT(raw,manifest,summary)
  write('variants.json',details)
  Object.assign(summary,{
    mandatoryFiles:Object.keys(details.files).length,passed:total-details.failed,failed:details.failed,
    assertions:details.assertions,failedSubtests:details.failedSubtests
  })
  summary.transportSHA256=checkTransport(read('https.jsonl'),manifest)
  assert.deepEqual(inputs(sources,true).hashes,input.hashes,'Pinned sources changed during execution')
  assert.equal(summary.failed,0,summary.failed+' WPT files failed')
  assert.equal(exit,0,'WPT process failed')
  summary.status='PASS'
  console.log('WPT',platform,summary.device,summary.passed+'/'+total,details.assertions+' subtests',sha)
} catch(error) {
  writeFileSync(log,String(error.stack ?? error)+'\n')
  throw error
} finally {
  rmSync(work,{recursive:true,force:true})
  closeSync(log)
  write('result.json',summary)
}
