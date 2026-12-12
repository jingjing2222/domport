import { execFileSync, spawnSync } from 'node:child_process'
import { closeSync, mkdirSync, openSync, readFileSync, writeFileSync, writeSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { parseArgs } from 'node:util'
import { fileURLToPath } from 'node:url'

const { values: { stage, sha, platform, out } } = parseArgs({
  options: Object.fromEntries(['stage', 'sha', 'platform', 'out', 'base', 'head'].map(key => [key, {type: 'string'}]))
})
const root = fileURLToPath(new URL('../../', import.meta.url))
const git = (...args) => execFileSync('git', args, {cwd:root, encoding:'utf8'}).trim()
if (!['fast','integration','w13','candidate','main'].includes(stage) || platform !== 'shared' ||
    !out || !isAbsolute(out) || sha !== git('rev-parse', 'HEAD')) {
  throw new Error('Expected a valid stage, shared platform, current SHA and a new absolute output directory')
}
if (git('status','--porcelain','--untracked-files=normal')) throw new Error('Expected a clean source checkout')
mkdirSync(out)
const path = join(out, 'run.log')
const log = openSync(path, 'wx')
const commands = [
  ['node', '--test', 'tests/webidl/generation.test.mjs'],
  ['node', 'contracts/codegen/main.mjs', 'all', '--check'],
  ['node', 'contracts/codegen/main.mjs', 'all'],
  ['node', 'contracts/codegen/main.mjs', 'all', '--check'],
  ['git', 'diff', '--exit-code', 'HEAD', '--', 'generated'],
  ['cargo', 'test', '--locked', '-p', 'domport-runtime', '--test', 'webidl'],
  ['node', 'tests/webidl/consumers.mjs', join(out, 'bundles')],
  ['cargo', 'run', '--locked', '-p', 'domport-runtime', '--example', 'webidl-probe', '--', join(out, 'bundles')],
]
let status = 'FAIL'
try {
  writeSync(log, `${stage} ${platform} ${sha}\n`)
  for (const [bin, ...args] of commands) {
    writeSync(log, '\n$ ' + [bin, ...args].join(' ') + '\n')
    const result = spawnSync(bin, args, {cwd:root, stdio:['ignore',log,log]})
    if (result.error) throw result.error
    if (result.status !== 0) throw new Error(bin + ' failed')
  }
  if (git('status','--porcelain','--untracked-files=all','--','generated')) throw new Error('Regeneration changed the checkout')
  status = 'PASS'
} finally {
  closeSync(log)
  process.stdout.write(readFileSync(path))
  writeFileSync(join(out,'result.json'), JSON.stringify({sha, stage, platform, status, evidence:'run.log'}, null, 2) + '\n')
}
