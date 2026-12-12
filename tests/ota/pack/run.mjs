import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { parseArgs } from 'node:util'
import { fileURLToPath } from 'node:url'

const {values:{stage,platform,sha,out}} = parseArgs({options:Object.fromEntries(
  ['stage','platform','sha','out','base','head'].map(key=>[key,{type:'string'}]))})
const cwd=fileURLToPath(new URL('../../../',import.meta.url))
const git=(...args)=>execFileSync('git',args,{cwd,encoding:'utf8'}).trim()
assert.equal(platform,'shared')
assert.ok(['fast','integration','w13','candidate','main'].includes(stage))
assert.equal(sha,git('rev-parse','HEAD'))
assert.equal(git('status','--porcelain','--untracked-files=normal'),'','dirty checkout')
assert.ok(isAbsolute(out))
mkdirSync(out)
const files=['pack.test.mjs','server.test.mjs'].map(name=>'tests/ota/pack/'+name)
const result=spawnSync(process.execPath,['--test','--test-reporter=tap',...files],{cwd,encoding:'utf8'})
const log=result.stdout+result.stderr
process.stdout.write(log)
writeFileSync(join(out,'pack.tap'),log,{flag:'wx'})
const status=result.status===0 && /^# pass [1-9]\d*$/m.test(log) &&
  /^# skipped 0$/m.test(log) && /^# todo 0$/m.test(log) ? 'PASS':'FAIL'
writeFileSync(join(out,'result.json'),JSON.stringify({sha,stage,platform,status,evidence:'pack.tap',
  suites:['ota.signed-release','ota.rejected-content']},null,2)+'\n',{flag:'wx'})
assert.equal(status,'PASS')
