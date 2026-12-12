import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { serve } from './server.mjs'
import { verify } from './verify.mjs'

process.chdir(fileURLToPath(new URL('../../../../', import.meta.url)))
const { values } = parseArgs({ options: Object.fromEntries(
  ['out', 'sha', 'platform', 'stage', 'head', 'base'].map(k => [k, { type: 'string' }])) })
const { out, sha, platform, stage } = values
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim()
assert.equal(sha, git('rev-parse', 'HEAD'))
assert.equal(git('status', '--porcelain', '--untracked-files=no'), '')
assert(['ios', 'android'].includes(platform))
assert(['integration', 'w13', 'candidate', 'main'].includes(stage))
assert(isAbsolute(out) && !existsSync(out))
mkdirSync(dirname(out), { recursive: true })
const json = (name, value) => writeFileSync(join(out, name), JSON.stringify(value, null, 2) + '\n')
const read = name => JSON.parse(readFileSync(join(out, name)))
const assets = mkdtempSync(join(tmpdir(), 'domport-source-'))
try {
  await serve(assets, platform, async site => {
    try {
      const child = spawn(process.execPath, ['tests/ota/source/hosts/driver.mjs', ...process.argv.slice(2)], {
        stdio: 'inherit', env: { ...process.env, DOMPORT_SOURCE_ASSETS: assets }
      })
      await new Promise((resolve, reject) => {
        child.once('error', reject)
        child.once('exit', (code, signal) => code === 0 ? resolve() : reject(
          new Error('Native ' + platform + ' runner exited ' + (signal ?? code))))
      })
    } finally {
      mkdirSync(out, { recursive: true })
      json('requests.json', site.requests)
    }
    assert.equal(sha, git('rev-parse', 'HEAD'))
    assert(site.offline(), 'Update service still running at reentry')
    const trace = read('trace.json')
    const proof = verify(trace, site, platform)
    // The ordinary platform base view cannot substitute for the SDK box.
    for (const phase of ['shown1', 'edited4']) {
      const counterfeit = structuredClone(trace)
      counterfeit.find(row => row.type === 'ready' && row.phase === phase).class =
        platform === 'ios' ? 'UIView' : 'android.view.View'
      assert.throws(() => verify(counterfeit, site, platform), { code: 'ERR_ASSERTION' })
    }
    json('observations.json', { ...read('observations.json'), ...proof, requests: 'requests.json' })
    json('result.json', { sha, status: 'PASS', evidence: 'observations.json' })
    console.log(platform, sha, proof)
  })
} catch (error) {
  mkdirSync(out, { recursive: true })
  writeFileSync(join(out, 'failure.log'), String(error.stack ?? error))
  json('result.json', { sha, status: 'FAIL', evidence: 'failure.log' })
  throw error
} finally { rmSync(assets, { recursive: true, force: true }) }
