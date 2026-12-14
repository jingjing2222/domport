import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const root = fileURLToPath(new URL('../../', import.meta.url))
const { values } = parseArgs({
  options: Object.fromEntries(['stage', 'platform', 'sha', 'out', 'base', 'head'].map(key => [key, { type: 'string' }]))
})
const { stage, platform, sha, out } = values
const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim()
if (!['integration', 'w13', 'candidate', 'main'].includes(stage) || !['ios', 'android'].includes(platform) || sha !== head || !out ||
    !isAbsolute(out) || existsSync(out)) {
  throw new Error('Provide --stage, --platform ios|android, current --sha and a fresh absolute --out directory')
}
mkdirSync(out, { recursive: true })
const evidence = 'native-text.log'
const result = spawnSync('bash', ['tests/text/mobile.sh', platform], {
  env: stage === 'integration' ? process.env : { ...process.env, DOMPORT_TEXT_RELEASE: '1' },
  cwd: root, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024
})
const log = [stage, platform, sha, result.stdout, result.stderr, result.error?.message].filter(Boolean).join('\n')
writeFileSync(join(out, evidence), log)
process.stdout.write(log)
const passed = result.status === 0 && log.includes('PASS live surface') && log.includes('PASS real backend')
writeFileSync(join(out, 'result.json'), JSON.stringify({ status: passed ? 'PASS' : 'FAIL', sha, evidence }) + '\n')
if (!passed) process.exitCode = 1
