import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { parseArgs } from 'node:util'
import { boot } from '../../../examples/rn/ios/boot.mjs'
import { json, root, text } from '../../../examples/rn/native.mjs'
import { serveRegistered } from './deployment.mjs'
import { checkRegistered } from './check.mjs'

const { values: { stage, platform, sha, out } } = parseArgs({ options: Object.fromEntries(
  ['stage', 'platform', 'sha', 'out', 'base', 'head'].map(k => [k, { type: 'string' }])) })
process.chdir(root)
assert(['ios', 'android'].includes(platform))
assert(['integration', 'w13', 'candidate', 'main'].includes(stage))
assert(isAbsolute(out) && !existsSync(out))
const clean = () => {
  assert.equal(text('git', 'rev-parse', 'HEAD'), sha)
  assert.equal(text('git', 'status', '--porcelain'), '')
}
clean()
mkdirSync(out, { recursive: true })
const work = mkdtempSync(join(tmpdir(), 'domport-registered-'))
const assets = join(work, 'assets')
mkdirSync(assets)
const output = name => join(out, name)
const run = (name, command, args, extra = {}) => {
  const fd = openSync(output(name), 'wx')
  try {
    execFileSync(command, args, { timeout: 1800000, stdio: ['ignore', fd, fd], env: { ...process.env, ...extra } })
  } finally {
    closeSync(fd)
    process.stdout.write(readFileSync(output(name)))
  }
  return readFileSync(output(name), 'utf8')
}

function mobile() {
  const existing = process.env.DOMPORT_SIMULATOR
  if (platform === 'android' || existing) {
    run('mobile.log', process.execPath, ['tests/ota/activation/mobile.mjs', platform])
    return
  }
  const device = text('xcrun', 'simctl', 'create', 'Domport-activation-' + process.pid,
    'com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro', 'com.apple.CoreSimulator.SimRuntime.iOS-26-5')
  assert.match(device, /^[A-F0-9-]{36}$/i)
  const sim = command => text('xcrun', 'simctl', command, device)
  try {
    boot(device, output('probe-boot.log'))
    run('mobile.log', process.execPath, ['tests/ota/activation/mobile.mjs', platform], { DOMPORT_SIMULATOR: device })
  } finally {
    try { sim('shutdown') } finally { sim('delete') }
  }
}

async function registered(deployment) {
  const isAndroid = platform === 'android'
  const serial = process.env.ANDROID_SERIAL
  const port = 'tcp:' + deployment.port
  const reverse = (...args) => text('adb', '-s', serial, 'reverse', ...args)
  if (isAndroid) {
    assert.match(serial ?? '', /^emulator-\d+$/)
    assert.equal(text('adb', '-s', serial, 'shell', 'getprop', 'ro.kernel.qemu'), '1')
    reverse('--no-rebind', port, port)
  }
  const env = { ...process.env, DOMPORT_REMOTE_TEST_CA: '1' }
  // Give the UI test its own device even if headless probes used a shared simulator.
  delete env.DOMPORT_SIMULATOR
  try {
    const child = spawn(process.execPath, ['tests/ota/activation/rn.mjs', platform, work, out, sha, stage],
      { stdio: 'inherit', env })
    const [code, signal] = await once(child, 'exit')
    assert.equal(code, 0, 'Registered RN host did not finish ' + (signal ?? code))
  } finally {
    json(output('requests.json'), deployment.requests)
    if (isAndroid) reverse('--remove', port)
  }
  return checkRegistered(out, sha, platform, deployment)
}

try {
  for (const [crate, suite, count] of [['domport-runtime', 'activation', 7], ['domport-ffi', 'recovery-ffi', 1]]) {
    const log = run(suite + '.log', 'cargo', ['test', '--locked', '-p', crate, '--test', suite,
      '--', '--nocapture', '--test-threads=2'])
    const pass = log.match(/test result: ok\. (\d+) passed; 0 failed; 0 ignored/)
    assert(pass && Number(pass[1]) >= count, 'Incomplete ' + suite)
  }
  const controller = run('cli.log', process.execPath, ['tests/ota/activation/cli.mjs'])
  assert.match(controller, /"transfer":"staged"/)
  mobile()
  let evidence
  await serveRegistered(assets, platform, async deployment => { evidence = await registered(deployment) })
  assert(evidence)
  clean()
  json(output('activation.json'), { sha, platform, stage, ...evidence,
    suites: ['activation.log', 'recovery-ffi.log', 'cli.log', 'mobile.log', 'trace.jsonl', 'launches.jsonl'] })
  json(output('result.json'), { status: 'PASS', sha, platform, stage, evidence: 'activation.json' })
} catch (error) {
  writeFileSync(output('failure.log'), String(error.stack ?? error))
  json(output('result.json'), { status: 'FAIL', sha, platform, stage, evidence: 'failure.log' })
  throw error
} finally { rmSync(work, { recursive: true, force: true }) }
