import { execFileSync, spawnSync } from 'node:child_process'
import { closeSync, mkdirSync, openSync, readFileSync, writeFileSync, writeSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { parseArgs } from 'node:util'
import { fileURLToPath } from 'node:url'

const {values:{stage,sha,platform,out}} = parseArgs({
  options: Object.fromEntries(['stage','sha','platform','out','base','head'].map(k => [k, {type:'string'}]))
})
const cwd = fileURLToPath(new URL('../../', import.meta.url))
const git = (...args) => execFileSync('git', args, {cwd, encoding:'utf8'}).trim()
if (!['fast','integration','w13','candidate','main'].includes(stage) || platform !== 'shared' ||
    !out || !isAbsolute(out) || sha !== git('rev-parse','HEAD') || git('status','--porcelain')) {
  throw new Error('Use a clean matching checkout, valid stage, shared platform and new absolute output directory')
}
mkdirSync(out)
const path = join(out, 'run.log')
const log = openSync(path, 'wx')
let status = 'FAIL'
try {
  writeSync(log, [stage, platform, sha].join(' ')+'\n')
  const args = ['test','--locked','-p','domport-runtime','--test','isolation']
  writeSync(log, '$ cargo '+args.join(' ')+'\n')
  const result = spawnSync('cargo', args, {cwd, stdio:['ignore',log,log]})
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error('isolation tests failed')
  status = 'PASS'
} finally {
  closeSync(log)
  process.stdout.write(readFileSync(path))
  writeFileSync(join(out,'result.json'),JSON.stringify({sha,stage,platform,status,evidence:'run.log'},null,2)+'\n')
}
