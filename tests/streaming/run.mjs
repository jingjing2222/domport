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
const args = ['test', '--locked', '-p', 'domport-runtime', '--lib', 'streaming::tests::',
  '--', '--nocapture', '--test-threads=1']
const run = spawnSync('cargo', args, { encoding: 'utf8', timeout: 900_000, maxBuffer: 16 << 20 })
const log = (run.stderr ?? '') + '\n' + (run.stdout ?? '')
writeFileSync(join(out, 'tests.log'), [sha, 'cargo ' + args.join(' '), log].join('\n'))
let status = 'FAIL'
try {
  if (run.error) throw run.error
  assert.equal(run.status, 0, log.slice(-4000))
  const result = log.match(/test result: ok\. (\d+) passed; 0 failed; 0 ignored;/)
  assert(Number(result?.[1]) >= 14, 'Missing mandatory streaming tests')
  assert.match(log, /before EOF: \/signal\/123\/loading/)
  const schedules = log.match(/passed (\d+) two-part schedules and a bytewise response/)
  assert(Number(schedules?.[1]) >= 400, 'Missing split coverage')
  console.log(result[1], 'passing tests,', schedules[1], 'split schedules and a gated gzip response')
  status = 'PASS'
} finally {
  writeFileSync(join(out, 'result.json'), JSON.stringify({ sha, status, evidence: 'tests.log' }) + '\n')
}
