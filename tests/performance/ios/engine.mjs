import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import {
  copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { inspectDevice, iosSigning, withPhysicalApp } from '../../e2e/full/devices/index.mjs'
import { applicationId, Unavailable } from '../../e2e/full/devices/identity.mjs'
import { runners } from '../../harness/evidence.mjs'
import { prepareEngine, verifyEngine } from '../engine/index.mjs'

const root = fileURLToPath(new URL('../../../', import.meta.url))
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const save = (name, value) => writeFileSync(name, JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 })

// Suppress raw signing arguments, local provisioning paths and device inventories.
function command(bin, args, cwd = root, timeout = 120000) {
  const step = spawnSync(bin, args, { cwd, timeout, maxBuffer: 64 << 20, stdio: ['ignore', 'pipe', 'pipe'] })
  if (step.status !== 0 || step.error) {
    const code = step.error?.code ?? step.status ?? 'incomplete'
    const reason = bin + ' could not complete the isolated engine operation (' + code + ')'
    if (step.error?.code === 'ENOENT' || (bin === 'xcodebuild' &&
        /no profiles for|requires a provisioning profile|signing certificate/i.test(step.stderr))) {
      throw new Unavailable(reason)
    }
    throw new Error(reason)
  }
  return step.stdout.toString().trim()
}

function current(sha) {
  assert.equal(command('git', ['rev-parse', 'HEAD']), sha)
  assert.equal(command('git', ['status', '--porcelain', '--untracked-files=no']), '')
}

// The temporary Xcode project contains exactly one native application target.
// It links the instrumented Rust staticlib. This allocator must never be linked
// into the startup timings or into an SDK shared with production applications.
function project(work, appId) {
  const objects = {}
  function entry(isa, value) {
    const id = (Object.keys(objects).length + 1).toString(16).toUpperCase().padStart(24, '0')
    objects[id] = { isa, ...value }
    return id
  }
  function reference(path, lastKnownFileType, sourceTree = '<group>') {
    return entry('PBXFileReference', { path, lastKnownFileType, sourceTree })
  }
  const input = reference('engine-input.json', 'text.json')
  const source = reference('EngineApp.swift', 'sourcecode.swift')
  const library = reference('libdomport.a', 'archive.ar')
  const product = reference('EngineProbe.app', 'wrapper.application', 'BUILT_PRODUCTS_DIR')
  const products = entry('PBXGroup', { name: 'Products', children: [product], sourceTree: '<group>' })
  const mainGroup = entry('PBXGroup', { children: [input, source, library, products], sourceTree: '<group>' })
  const configuration = buildSettings => entry('XCConfigurationList', {
    buildConfigurations: [entry('XCBuildConfiguration', { name: 'Release', buildSettings })],
    defaultConfigurationName: 'Release', defaultConfigurationIsVisible: 0
  })
  const target = entry('PBXNativeTarget', {
    name: 'EngineProbe', productName: 'EngineProbe', productReference: product,
    productType: 'com.apple.product-type.application', dependencies: [], buildRules: [],
    buildConfigurationList: configuration({
      PRODUCT_BUNDLE_IDENTIFIER: appId, PRODUCT_NAME: 'EngineProbe', TARGETED_DEVICE_FAMILY: '1',
      SWIFT_OBJC_BRIDGING_HEADER: 'domport_engine.h', GENERATE_INFOPLIST_FILE: 'YES',
      LIBRARY_SEARCH_PATHS: ['$(SRCROOT)', '$(inherited)'],
      INFOPLIST_KEY_UIApplicationSceneManifest_Generation: 'YES',
      INFOPLIST_KEY_UILaunchScreen_Generation: 'YES', MARKETING_VERSION: '1.0', CURRENT_PROJECT_VERSION: '1'
    }),
    buildPhases: [['Sources', source], ['Frameworks', library], ['Resources', input]].map(([kind, fileRef]) =>
      entry('PBX' + kind + 'BuildPhase', { buildActionMask: 2147483647, runOnlyForDeploymentPostprocessing: 0,
        files: [entry('PBXBuildFile', { fileRef })] }))
  })
  const rootObject = entry('PBXProject', {
    compatibilityVersion: 'Xcode 14.0', mainGroup, productRefGroup: products, targets: [target],
    projectDirPath: '', projectRoot: '', developmentRegion: 'en', knownRegions: ['en', 'Base'],
    buildConfigurationList: configuration({
      SDKROOT: 'iphoneos', IPHONEOS_DEPLOYMENT_TARGET: runners.ios.deploymentTarget,
      SWIFT_VERSION: '5.0', SWIFT_OPTIMIZATION_LEVEL: '-O', SWIFT_COMPILATION_MODE: 'wholemodule',
      ENABLE_TESTABILITY: 'NO', ENABLE_CODE_COVERAGE: 'NO', CLANG_ENABLE_MODULES: 'YES',
      OTHER_LDFLAGS: ['$(inherited)', '-framework', 'Security', '-framework', 'SystemConfiguration', '-lc++']
    })
  })
  const path = join(work, 'EngineProbe.xcodeproj')
  mkdirSync(path)
  save(join(path, 'project.pbxproj'), { archiveVersion: '1', objectVersion: '56', classes: {}, objects, rootObject })
  command('plutil', ['-convert', 'xml1', join(path, 'project.pbxproj')])
  return path
}

function build({ input, appId, sha, physical, compileOnly, work }) {
  const signing = physical && !compileOnly ? iosSigning() : ['CODE_SIGNING_ALLOWED=NO']
  const target = physical ? 'aarch64-apple-ios' : 'aarch64-apple-ios-sim'
  const args = ['build', '--locked', '--release', '--target', target, '-p', 'domport-ffi', '--features', 'engine-probe']
  command('cargo', args, root, 3600000)
  current(sha)
  const library = resolve(root, process.env.CARGO_TARGET_DIR ?? 'target', target, 'release', 'libdomport.a')
  // Inspect the Mach-O symbols consumed by ld. Rust's embedded LLVM IR
  // may use attributes newer than the platform's bitcode reader accepts.
  const symbols = command('xcrun', ['nm', '--no-llvm-bc', '-gjU', library])
  assert(symbols.split('\n').includes('_dp_engine_probe'), 'Missing engine-probe implementation')
  copyFileSync(library, join(work, 'libdomport.a'))
  copyFileSync(input, join(work, 'engine-input.json'))
  for (const name of ['ios/EngineApp.swift', 'engine/domport_engine.h']) {
    copyFileSync(join(root, 'tests/performance', name), join(work, name.split('/').at(-1)))
  }
  const sdk = physical ? 'iphoneos' : 'iphonesimulator'
  const derived = join(work, 'derived')
  command('xcodebuild', ['-project', project(work, appId), '-scheme', 'EngineProbe',
    '-configuration', 'Release', '-destination', 'generic/platform=iOS' + (physical ? '' : ' Simulator'),
    '-sdk', sdk, '-derivedDataPath', derived, '-jobs', '1', 'ARCHS=arm64', ...signing, 'build'], work, 600000)
  const artifact = join(derived, 'Build/Products/Release-' + sdk, 'EngineProbe.app')
  assert(readFileSync(join(artifact, 'engine-input.json')).equals(readFileSync(input)))
  const executable = join(artifact, 'EngineProbe')
  assert.equal(command('xcrun', ['lipo', '-archs', executable]), 'arm64')
  current(sha)
  return { artifact, target, binarySHA256: hash(readFileSync(executable)), staticSHA256: hash(readFileSync(library)) }
}

async function withSimulator({ artifact, appId }, run) {
  const sim = (...args) => command('xcrun', ['simctl', ...args])
  const pin = runners.ios.simulator
  const model = 'com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro'
  const os = 'com.apple.CoreSimulator.SimRuntime.iOS-' + pin.os.replaceAll('.', '-')
  const selected = process.env.DOMPORT_SIMULATOR
  const id = selected || sim('create', 'Domport-Engine-' + process.pid, model, os)
  assert.match(id, /^[a-fA-F0-9-]{36}$/)
  let installed = false
  try {
    if (!selected) sim('bootstatus', id, '-b')
    const devices = JSON.parse(sim('list', 'devices', 'booted', '-j')).devices[os]
    assert(devices?.some(d => d.udid === id && d.deviceTypeIdentifier === model), 'Wrong iOS simulator')
    const version = join(sim('getenv', id, 'SIMULATOR_ROOT'), 'System/Library/CoreServices/SystemVersion.plist')
    assert.equal(command('/usr/libexec/PlistBuddy', ['-c', 'Print :ProductBuildVersion', version]), pin.build)
    assert(!sim('listapps', id).includes(appId))
    sim('install', id, artifact)
    installed = true
    const container = sim('get_app_container', id, appId, 'data')
    return await run({ device: pin.model, osBuild: pin.build,
      launch: () => sim('launch', id, appId),
      async read(name, { timeoutMs }) {
        const until = performance.now() + timeoutMs
        const source = join(container, name)
        while (performance.now() < until) {
          if (existsSync(source)) return readFileSync(source)
          await delay(250)
        }
        throw new Unavailable('The simulator app did not produce its engine evidence')
      }
    })
  } finally {
    if (!selected) {
      try { sim('shutdown', id) } finally { sim('delete', id) }
    } else if (installed) sim('uninstall', id, appId)
  }
}

export async function runEngineIOS({ out, stage, sha, platform = 'ios', compileOnly = false }) {
  assert.equal(platform, 'ios')
  assert(['integration', 'w13', 'candidate', 'main'].includes(stage))
  assert.match(sha, /^[a-f0-9]{40}$/)
  assert(isAbsolute(out))
  const physical = stage !== 'integration'
  const options = { out, stage, platform, sha }
  const status = join(out, 'result.json')
  assert(!existsSync(status), 'Fresh engine output required')
  const appId = applicationId('dev.domport.engine.r' + randomBytes(12).toString('hex'))
  const work = mkdtempSync(join(tmpdir(), 'domport-engine-'))
  try {
    if (physical && !compileOnly) {
      const hardware = inspectDevice('ios')
      if (!hardware.available) throw new Unavailable(hardware.reason)
    }
    const files = await prepareEngine(options)
    const { artifact, ...binary } = build({ work, input: files.input, appId, sha, physical, compileOnly })
    const feature = { ...binary, sha, platform, stage, release: true, profile: 'Release -O', signed: physical && !compileOnly }
    save(join(out, 'engine-build.json'), feature)
    if (compileOnly) {
      const result = { sha, stage, platform, status: 'NOT RUN', evidence: 'engine-build.json' }
      save(status, result)
      return result
    }
    const run = async session => {
      await session.launch()
      const receipt = await session.read('Documents/engine-receipt.json', { timeoutMs: 180000 })
      writeFileSync(join(out, 'engine-receipt.json'), receipt, { flag: 'wx', mode: 0o600 })
      const proof = JSON.parse(receipt)
      assert.equal(proof.code, 0, 'Native engine probe failed')
      assert.equal(proof.status, 'completed')
      assert.equal(proof.mainThread, false)
      assert.equal(proof.simulator, !physical)
      assert(BigInt(proof.finishedNs) > BigInt(proof.startedNs))
      assert.equal(proof.inputSHA256, hash(readFileSync(files.input)))
      assert.equal(proof.binarySHA256, binary.binarySHA256)
      const result = await session.read('Documents/engine.json', { timeoutMs: 30000 })
      assert.equal(proof.reportSHA256, hash(result))
      writeFileSync(files.report, result, { flag: 'wx', mode: 0o600 })
      save(files.device, { ...binary, physical, device: session.device, osBuild: session.osBuild })
    }
    if (physical) await withPhysicalApp({ platform, artifact, appId, sha }, run)
    else await withSimulator({ artifact, appId }, run)
    current(sha)
    const summary = verifyEngine(options)
    save(status, summary)
    return summary
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: { stage: { type: 'string' }, sha: { type: 'string' },
    out: { type: 'string' }, 'compile-only': { type: 'boolean' } } })
  try {
    const result = await runEngineIOS({ ...values, compileOnly: values['compile-only'] })
    console.log('iOS engine', result.status, result.evidence)
  } catch (error) {
    const unavailable = error instanceof Unavailable
    const state = unavailable ? 'BLOCKED' : 'FAIL'
    if (values.out && isAbsolute(values.out)) {
      mkdirSync(values.out, { recursive: true })
      const file = join(values.out, 'result.json')
      if (!existsSync(file)) save(file, { sha: values.sha, platform: 'ios', stage: values.stage,
        status: state, reason: unavailable ? error.message : 'Engine capture or verification failed' })
    }
    console.error(unavailable ? error.message : 'Engine capture or verification failed')
    process.exitCode = 1
  }
}
