import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

process.chdir(fileURLToPath(new URL('../../', import.meta.url)))
const { values } = parseArgs({ options: Object.fromEntries(
  ['out', 'sha', 'platform', 'stage', 'head', 'base'].map(k => [k, { type: 'string' }])) })
const { out, sha, stage, platform } = values
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim()
assert.equal(platform, 'shared')
assert(['fast', 'integration', 'w13', 'candidate', 'main'].includes(stage))
assert.equal(sha, git('rev-parse', 'HEAD'))
assert.equal(git('status', '--porcelain', '--untracked-files=no'), '')
assert(isAbsolute(out))
mkdirSync(dirname(out), { recursive: true })
mkdirSync(out)
const args = ['test', '--locked', '-p', 'domport-runtime', '--lib', 'resources::tests::',
  '--', '--nocapture', '--test-threads=1']
const run = spawnSync('cargo', args, { encoding: 'utf8', timeout: 900_000, maxBuffer: 16 << 20 })
const log = (run.stderr ?? '') + '\n' + (run.stdout ?? '')
writeFileSync(join(out, 'tests.log'), [sha, 'cargo ' + args.join(' '), log].join('\n'))
let status = 'FAIL'
try {
  if (run.error) throw run.error
  assert.equal(run.status, 0, log.slice(-4000))
  const result = log.match(/test result: ok\. (\d+) passed; 0 failed; 0 ignored;/)
  assert(Number(result?.[1]) >= 16, 'Missing mandatory resource tests')
  assert.match(log, /Two security-matched preloads reused/)
  assert.match(log, /Applied width 123 and imported height 47/)
  assert.match(log, /Live HTTP reverse CSS, redirect, nested import, exact preload reuse and ETag 304 verified/)
  assert.match(log, /Live HTTP cross-origin request denied/)
  console.log(result[1], 'passing resource tests, reversed CSS, nested imports and exact preload keys')
  status = 'PASS'
} finally {
  writeFileSync(join(out, 'result.json'), JSON.stringify({ sha, status, evidence: 'tests.log' }) + '\n')
}
