import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { parseArgs } from 'node:util'
import { withReferenceBrowsers } from '../../harness/services.mjs'
import { verifyPlain } from '../plain/reference.mjs'
import { matrix, run, sha256 } from './assets.mjs'
import { cases } from './site.mjs'
import { verifySite } from './verify.mjs'

const { values } = parseArgs({ options: Object.fromEntries(
  ['platform', 'stage', 'sha', 'out', 'base', 'head'].map(name => [name, { type: 'string' }])) })
const { platform, stage, sha, out } = values
assert.ok(['ios', 'android'].includes(platform))
assert.ok(['integration', 'w13', 'candidate', 'main'].includes(stage))
assert.ok(isAbsolute(out))
assert.equal(sha, run('git', ['rev-parse', 'HEAD']).toString().trim())
assert.equal(run('git', ['status', '--porcelain', '--untracked-files=no']).length, 0)
mkdirSync(out, { mode: 0o700 })
const json = (name, object) => writeFileSync(join(out, name), JSON.stringify(object, null, 2) + '\n',
  { mode: 0o600, flag: 'wx' })

function provision() {
  // Device provisioning is recorded separately from the desktop references.
  // Native execution and remote acceptance belong to S08.
  const runners = matrix('runners')
  assert.equal(process.platform, 'darwin')
  assert.equal(process.arch, runners.runner.arch)
  assert.equal(run('sw_vers', ['-buildVersion']).toString().trim(), runners.runner.build)
  run('docker', ['version', '--format', '{{.Server.Version}}'])
  if (platform === 'ios') {
    const { simulator } = runners.ios
    const { runtimes } = JSON.parse(run('xcrun', ['simctl', 'list', 'runtimes', '--json']))
    assert.ok(runtimes.some(runtime => runtime.isAvailable && runtime.version === simulator.os &&
      runtime.buildversion === simulator.build))
    return simulator
  }
  const serial = process.env.ANDROID_SERIAL
  assert.match(serial, /^emulator-\d+$/)
  const fingerprint = run('adb', ['-s', serial, 'shell', 'getprop', 'ro.build.fingerprint']).toString().trim()
  const image = runners.android.avdImages.find(image => image.fingerprint === fingerprint)
  assert.ok(image)
  return image
}

let point = ['provision']
function progress(next) {
  point = next
  console.log('S06', ...point)
}

const results = { sha, platform, stage, role: 'desktop-reference', host: matrix('browsers').environment,
  browsers: matrix('browsers').engines, sites: {} }
try {
  results.provisionedTarget = provision()
  progress(['plain'])
  results.plain = await withReferenceBrowsers(async (browser, name) => {
    const { frame, ...observation } = await verifyPlain(browser)
    const path = name + '-early.png'
    writeFileSync(join(out, path), frame, { flag: 'wx' })
    return { ...observation, frame: { path, sha256: sha256(frame) } }
  })
  const seeds = new Set()
  for (const key of cases) {
    progress([key, 'bootstrap'])
    const result = await verifySite(key, progress)
    seeds.add(result.manifest.contentHash)
    const path = key + '.json'
    json(path, result)
    results.sites[key] = { path, contentHash: result.manifest.contentHash,
      browsers: Object.fromEntries(Object.entries(result.engines).map(([name, data]) => [name,
        { liveResponses: data.live.responses.length, replayResponses: data.replay.responses.length }])) }
  }
  assert.equal(seeds.size, 1)
  assert.equal(Object.keys(results.sites).length, 6)
  json('observations.json', results)
  json('result.json', { sha, platform, stage, status: 'PASS', evidence: 'observations.json' })
  console.log('Verified six WordPress deployments, two reference browsers, live and fixed-response replay')
} catch (error) {
  // Assertion arguments, Playwright call logs and HTTP URLs may contain tokens.
  const status = point[0] === 'provision' ? 'BLOCKED' : 'FAIL'
  const frame = String(error.stack).split('\n').map(line =>
    line.match(/\/(browser|site|gateway|assets|verify|run|reference|frame)\.mjs:\d+:\d+/)?.[0]).find(Boolean)
  const failure = { sha, platform, stage, status, point, error: error.name, frame }
  json('result.json', failure)
  console.error(JSON.stringify(failure))
  if (status === 'FAIL') process.exitCode = 1
}
