import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { withServer } from '../server.mjs'
import { verify } from './verify.mjs'
import { markers } from './markers.mjs'

process.chdir(fileURLToPath(new URL('../../../', import.meta.url)))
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
const assets = mkdtempSync(join(tmpdir(), 'domport-navigation-'))
const nonce = randomBytes(16).toString('hex')
const slow = markers({
  platform, nonce, serial: process.env.ANDROID_SERIAL,
  target: () => readFileSync(join(assets, 'test-device'), 'utf8')
})
try {
  await withServer(async ({ ca, baseUrl, logs }) => {
    // A pending, locally trusted call must die with its original document.
    // No manifest is served with the remote response.
    const fixture = file => readFileSync('examples/web/assets/extensions/' + file, 'utf8')
    const trusted = fixture('app.js') + '\ncheckExtensions()\n'
    const manifest = fixture('domport.requires.json')
    writeFileSync(join(assets, 'navigation.json'), JSON.stringify({ ca, baseUrl, trusted, manifest, nonce }))
    try {
      const child = spawn(process.execPath, ['tests/url/hosts/driver.mjs', ...process.argv.slice(2)], {
        stdio: 'inherit', env: { ...process.env, DOMPORT_NAVIGATION_ASSETS: assets }
      })
      await new Promise((resolve, reject) => {
        child.once('error', reject)
        child.once('exit', (code, signal) => code === 0 ? resolve() : reject(
          new Error('Native ' + platform + ' runner exited ' + (signal ?? code))))
      })
    } finally {
      mkdirSync(out, { recursive: true })
      json('requests.json', logs)
      json('markers.json', slow.events)
    }
    assert.equal(sha, git('rev-parse', 'HEAD'))
    await slow.finish()
    const proof = verify(read('trace.json'), logs, baseUrl, platform)
    json('observations.json', { ...read('observations.json'), ...proof, requests: 'requests.json', markers: 'markers.json' })
    json('result.json', { sha, status: 'PASS', evidence: 'observations.json' })
    console.log(platform, sha, proof)
  }, { holdNext: true, onStart: slow.start, onSlow: slow.received })
} catch (error) {
  mkdirSync(out, { recursive: true })
  writeFileSync(join(out, 'failure.log'), String(error.stack ?? error))
  json('result.json', { sha, status: 'FAIL', evidence: 'failure.log' })
  throw error
} finally { rmSync(assets, { recursive: true, force: true }) }
