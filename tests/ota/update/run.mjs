import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { closeSync, mkdirSync, openSync, readFileSync, writeFileSync, writeSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const {values:{stage,platform,sha,out}}=parseArgs({
  options:Object.fromEntries(['stage','platform','sha','out','base','head'].map(key=>[key,{type:'string'}])),
})
const cwd=fileURLToPath(new URL('../../../',import.meta.url))
const git=(...args)=>execFileSync('git',args,{cwd,encoding:'utf8'}).trim()
assert.ok(['fast','integration','w13','candidate','main'].includes(stage))
assert.equal(platform,'shared')
assert.equal(sha,git('rev-parse','HEAD'))
assert.equal(git('status','--porcelain'),'')
assert.ok(isAbsolute(out))
mkdirSync(out)
const evidence='run.log', path=join(out,evidence)
const log=openSync(path,'wx')
let status='FAIL'
try {
  const args=['test','--locked','-p','domport-runtime','--test','update-client','--','--show-output','--test-threads=2']
  writeSync(log,[stage,platform,sha].join(' ')+'\n$ cargo '+args.join(' ')+'\n')
  const test=spawnSync('cargo',args,{cwd,stdio:['ignore',log,log]})
  if (test.error) throw test.error
  assert.equal(test.status,0)
  const trace=readFileSync(path,'utf8')
  assert.match(trace,/test result: ok\. [1-9]\d* passed; 0 failed; 0 ignored/)
  for (const observation of [
    'presentation previous=1 active=1 edits=1 next=2 before=0',
    'SIGKILL stable=1 resumed=32768 next=2', 'prefetch stable=2 approved=1 quarantined=1 next=2',
    'cancel delay','cancel failed','cancel normal', 'cancel ignored-range', 'cancel corrupt-prefix',
    'retry retry', 'retry disconnect', 'retry interrupted',
    'rejected wrong-app','rejected wrong-os','rejected wrong-abi','rejected signature',
    'rejected unexpected-304','rejected tampered','rejected short-length','rejected failed',
  ]) assert.ok(trace.includes(observation),'Missing '+observation)
  status='PASS'
} finally {
  closeSync(log)
  process.stdout.write(readFileSync(path))
  writeFileSync(join(out,'result.json'),JSON.stringify({sha,stage,platform,status,evidence},null,2)+'\n')
}
