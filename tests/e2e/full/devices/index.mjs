import { spawnSync } from 'node:child_process'
import {
  lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, rmdirSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { runners } from '../../../harness/evidence.mjs'
import {
  androidIdentity, appleIdentity, applicationId, containerFile, requireTarget, Unavailable
} from './identity.mjs'

const root = fileURLToPath(new URL('../../../../', import.meta.url))
const scratch = () => mkdtempSync(join(tmpdir(), 'domport-device-'))
const remove = path => rmSync(path, { recursive: true, force: true })

// Neither command arguments nor device output enter a thrown error or a log.
// Prevent a caller's DEVICECTL_CHILD_* variables from leaking into the app.
function command(tool, args, timeout = 90000) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('DEVICECTL_CHILD_')))
  const task = spawnSync(tool, args, { cwd: root, env, timeout, maxBuffer: 128 << 20,
    stdio: ['ignore', 'pipe', 'pipe'] })
  requireTarget(task.status === 0 && !task.error, 'Device tool unavailable, disconnected or rejected operation')
  return task.stdout
}
const text = (tool, ...args) => command(tool, args).toString('utf8').trim()
function selection(platform, sha) {
  requireTarget(['android', 'ios'].includes(platform), 'Unknown device platform')
  requireTarget(typeof sha === 'string' && /^[0-9a-f]{40}$/.test(sha) &&
    process.env.DOMPORT_PHYSICAL_RUN === sha && text('git', 'rev-parse', 'HEAD') === sha,
  'No physical run selected for this checkout')
  const id = process.env[platform === 'ios' ? 'DOMPORT_IOS_DEVICE' : 'DOMPORT_ANDROID_DEVICE']
  requireTarget(typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9:._-]{4,127}$/.test(id) &&
    !id.startsWith('emulator-'), 'A physical device has not been selected')
  return id
}

function ctl(id, action, args = [], timeout = 45) {
  const dir = scratch()
  try {
    const path = join(dir, 'result.json')
    command('xcrun', ['devicectl', 'device', ...action, '--device', id, '--quiet',
      '--timeout', String(timeout), '--json-output', path, ...args], (timeout + 10) * 1000)
    const reply = JSON.parse(readFileSync(path))
    requireTarget(reply.info?.outcome === 'success', 'iPhone operation did not complete')
    return reply.result
  } catch {
    throw new Unavailable('iPhone operation unavailable or declined')
  } finally { remove(dir) }
}

function android(id, ...args) {
  return command('adb', ['-s', id, ...args])
}
function handset(platform, id) {
  if (platform === 'ios') return appleIdentity(ctl(id, ['info', 'details']))
  const shell = (...args) => android(id, 'shell', ...args).toString().trim()
  const prop = key => shell('getprop', key)
  requireTarget(android(id, 'get-state').toString().trim() === 'device', 'Android device is offline')
  return androidIdentity({
    boot: prop('sys.boot_completed'), emulator: prop('ro.kernel.qemu'),
    model: prop('ro.product.model'), os: prop('ro.build.version.release'),
    osBuild: prop('ro.build.fingerprint'), api: prop('ro.build.version.sdk'),
    abi: prop('ro.product.cpu.abi'), screen: shell('wm', 'size'), density: shell('wm', 'density')
  })
}

export function inspectDevice(platform) {
  try { return handset(platform, selection(platform, process.env.DOMPORT_PHYSICAL_RUN)) }
  catch (error) {
    return { platform, available: false, reason: error instanceof Unavailable ? error.message : 'Device unavailable' }
  }
}

// Pass only to the local builder. Never log these arguments. No provisioning
// updates, profile creation, team changes or signing key export.
export function iosSigning() {
  const { DOMPORT_IOS_TEAM: team, DOMPORT_IOS_PROFILE: profile } = process.env
  requireTarget(typeof team === 'string' && /^[A-Z0-9]{10}$/.test(team), 'A local iOS signing team is required')
  if (profile) requireTarget(/^[A-Za-z0-9 ._*-]{1,170}$/.test(profile), 'Invalid local provisioning profile name')
  return ['CODE_SIGNING_ALLOWED=YES', 'CODE_SIGNING_REQUIRED=YES', 'DEVELOPMENT_TEAM=' + team,
    'CODE_SIGN_IDENTITY=Apple Development',
    ...(profile ? ['CODE_SIGN_STYLE=Manual', 'PROVISIONING_PROFILE_SPECIFIER=' + profile]
      : ['CODE_SIGN_STYLE=Automatic'])]
}

function verifyApplication(platform, artifact, appId) {
  requireTarget(isAbsolute(artifact) && !lstatSync(artifact).isSymbolicLink(), 'Missing local test application')
  if (platform === 'ios') {
    const plist = join(artifact, 'Info.plist')
    const info = name => text('/usr/libexec/PlistBuddy', '-c', 'Print :' + name, plist)
    requireTarget(info('CFBundleIdentifier') === appId && info('DTPlatformName') === 'iphoneos',
      'The signed phone build and application ID differ')
    command('codesign', ['--verify', '--deep', '--strict', artifact])
  } else {
    const sdk = process.env.ANDROID_HOME ?? process.env.ANDROID_SDK_ROOT
    requireTarget(Boolean(sdk), 'Android SDK unavailable')
    const tools = join(sdk, 'build-tools', runners.android.buildTools)
    const pkg = text(join(tools, 'aapt2'), 'dump', 'badging', artifact).match(/^package: name='([^']+)'/m)?.[1]
    requireTarget(pkg === appId, 'The signed APK and application ID differ')
    command(join(tools, 'apksigner'), ['verify', artifact])
  }
}

function installed(platform, id, appId) {
  if (platform === 'ios') {
    const inventory = ctl(id, ['info', 'apps'], ['--include-all-apps', '--bundle-id', appId])
    requireTarget(Array.isArray(inventory?.apps), 'Unable to determine if application is installed')
    return inventory.apps.length !== 0
  }
  const result = android(id, 'shell', 'pm', 'list', 'packages', '-u', appId)
  return result.toString().trim().length !== 0
}

function application(platform, id, appId, activity, identity, active) {
  const ensureActive = () => requireTarget(active(), 'Device session has ended')
  return Object.freeze({
    ...identity,
    async launch() {
      ensureActive()
      if (platform === 'ios') ctl(id, ['process', 'launch'], [appId])
      else {
        requireTarget(/^(?:[a-z][A-Za-z0-9_.]*)?\.[A-Za-z][A-Za-z0-9_]*$/.test(activity),
          'Missing application Activity')
        const result = android(id, 'shell', 'am', 'start', '-W', '-n', appId + '/' + activity)
        requireTarget(/^Status: ok$/m.test(result.toString()), 'Unable to launch test application')
      }
    },
    async read(file, { timeoutMs = 90000 } = {}) {
      containerFile(platform, file)
      requireTarget(Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 3600000,
        'Invalid collection timeout')
      const until = performance.now() + timeoutMs
      const dir = scratch()
      try {
        do {
          ensureActive()
          try {
            let bytes
            if (platform === 'ios') {
              const destination = join(dir, 'capture')
              rmSync(destination, { force: true })
              ctl(id, ['copy', 'from'], ['--domain-type', 'appDataContainer', '--domain-identifier', appId,
                '--source', file, '--destination', destination], 20)
              const stat = lstatSync(destination)
              requireTarget(stat.isFile() && stat.size <= (128 << 20), 'Invalid capture')
              bytes = readFileSync(destination)
            } else {
              bytes = android(id, 'exec-out', 'run-as', appId, 'cat', file)
              // adb exec-out does not reliably relay the process exit status.
              if (/^(?:run-as:|cat: |error:)/.test(bytes.subarray(0, 10).toString())) bytes = null
            }
            if (bytes?.length) return bytes
          } catch (error) {
            if (!(error instanceof Unavailable)) throw error
          }
          await delay(1000)
        } while (performance.now() < until)
        throw new Unavailable('No completed capture from the temporary test application')
      } finally { remove(dir) }
    }
  })
}

export async function withPhysicalApp({ platform, sha, artifact, appId, activity = '.MainActivity' }, run) {
  applicationId(appId)
  const id = selection(platform, sha)
  verifyApplication(platform, artifact, appId)
  const lock = join(tmpdir(), 'domport-hardware-' + platform + '.lock')
  try { mkdirSync(lock, { mode: 0o700 }) } catch { throw new Unavailable('Another hardware session is active') }
  let owned = false
  let active = false
  try {
    const identity = handset(platform, id)
    requireTarget(!installed(platform, id, appId), 'Test application ID is already in use')
    if (platform === 'ios') ctl(id, ['install', 'app'], [artifact], 120)
    else {
      const install = android(id, 'install', '-t', artifact)
      requireTarget(/^Success$/m.test(install.toString()), 'Unable to install temporary test application')
    }
    owned = true
    requireTarget(installed(platform, id, appId), 'Temporary application not installed')
    active = true
    return await run(application(platform, id, appId, activity, identity, () => active))
  } finally {
    active = false
    try {
      if (owned) {
        if (platform === 'ios') ctl(id, ['uninstall', 'app'], [appId])
        else requireTarget(/^Success$/m.test(android(id, 'uninstall', appId).toString()),
          'Temporary test application removal failed')
        requireTarget(!installed(platform, id, appId), 'Temporary test application cleanup incomplete')
      }
    } finally { rmdirSync(lock) }
  }
}
