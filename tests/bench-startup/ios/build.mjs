import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { closeSync, copyFileSync, cpSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { iosSigning } from '../../e2e/full/devices/index.mjs'
import { applicationId } from '../../e2e/full/devices/identity.mjs'
import { digest } from '../assets.mjs'

const root = fileURLToPath(new URL('../../../', import.meta.url))
const here = fileURLToPath(new URL('.', import.meta.url))
const swift = (...files) => files.map(file => readFileSync(join(here, file + '.swift'), 'utf8')).join('\n')
const edit = (name, fn) => {
  const original = readFileSync(name, 'utf8')
  const value = fn(original)
  assert.notEqual(value, original)
  writeFileSync(name, value)
}

function headers(work, scenes) {
  const src = 'crates/domport-ffi/src/'
  const columns = {
    DomportCore: ['contracts/include/domport.h', src + 'extensions/domport_extensions.h'],
    DomportTextCore: [src + 'text/domport_text.h'],
    DomportImageCore: [src + 'images/domport_images.h'],
    DomportRecoveryCore: [src + 'recovery/domport_recovery.h'],
    DomportRemoteCore: [src + 'remote/domport_remote.h'],
    DomportAppCore: [src + 'sources/domport_sources.h']
  }
  for (const name of ['pointer','forms','accessibility']) {
    const path = src + name + '/domport_' + name + '.h'
    if (existsSync(join(root, path))) columns.DomportCore.push(path)
  }
  if (scenes) columns.DomportCore.push('tests/performance/scenes/observer.h')
  const include = join(work, 'headers')
  mkdirSync(include)
  const modules = []
  for (const [name, files] of Object.entries(columns)) {
    for (const file of files) copyFileSync(join(root, file), join(include, basename(file)))
    modules.push('module ' + name + ' { ' + files.map(file => 'header "' + basename(file) + '"').join(' ') + ' export * }')
  }
  writeFileSync(join(include, 'module.modulemap'), modules.join('\n') + '\n')
  return include
}

export function stageInputs(assets, staged, required) {
  assert(required.length > 0 && new Set(required).size === required.length)
  for (const file of required) {
    assert(/^[A-Za-z0-9][A-Za-z0-9_.-]*(?:\/[A-Za-z0-9][A-Za-z0-9_.-]*)*$/.test(file),
      'Expected a relative benchmark input')
    assert.equal(realpathSync(join(assets, file)), join(realpathSync(assets), file), 'Linked benchmark input')
    mkdirSync(dirname(join(staged, file)), { recursive: true })
    copyFileSync(join(assets, file), join(staged, file))
  }
}

// All project changes are confined to this private, ephemeral build root.
// App signing logs and private loopback credentials do not enter the export.
export function build({ work, assets, sha, physical, appId, schedule, unsigned = false, scenes = null }) {
  applicationId(appId)
  assert.equal(schedule.sha, sha)
  assert.equal(schedule.platform, 'ios')
  assert.equal(schedule.physical, physical)
  assert.match(sha, /^[a-f0-9]{40}$/)
  const signing = physical && !unsigned ? iosSigning() : ['CODE_SIGNING_ALLOWED=NO']
  const target = physical ? 'aarch64-apple-ios' : 'aarch64-apple-ios-sim'
  const targetDir = resolve(root, process.env.CARGO_TARGET_DIR ?? 'target')
  const invoke = (cwd, tool, args) => {
    const log = openSync(join(work, 'local.log'), 'a', 0o600)
    try {
      const run = spawnSync(tool, args, { cwd, timeout: 3600000, stdio: ['ignore', log, log] })
      assert.equal(run.status, 0, 'Startup build failed during ' + tool)
    } finally { closeSync(log) }
  }
  const feature = scenes ? 'web-scene,remote-test-ca' : 'startup-probe,remote-test-ca'
  invoke(root, 'cargo', ['build', '--locked', '--release', '--features', feature,
    '-p', 'domport-ffi', '--target', target])
  for (const dir of ['platforms/ios', 'examples/ios', 'contracts/fixtures',
    'generated/extensions/ios', 'examples/web/assets/extensions']) {
    cpSync(join(root, dir), join(work, dir), { recursive: true,
      filter: file => !['.build', '.swiftpm', 'xcuserdata', 'DomportCore.xcframework'].includes(basename(file)) })
  }
  const ios = join(work, 'platforms/ios')
  // Stage test-only pointer timing in the disposable SDK copy.
  scenes?.instrument?.(ios)
  const sample = join(work, 'examples/ios')
  const framework = join(ios, 'Runtime/DomportCore.xcframework')
  const archive = join(targetDir, target, 'release/libdomport.a')
  invoke(work, 'xcodebuild', ['-create-xcframework', '-library', archive, '-headers', headers(work, scenes), '-output', framework])
  const app = join(ios, 'RuntimeTests/App')
  const project = join(sample, 'DomportPlayground.xcodeproj')
  writeFileSync(join(sample, 'App/Playground.swift'), '')
  writeFileSync(join(sample, 'UITests/MountTests.swift'), '')
  const application = scenes ? scenes.app : swift('Scene', 'Controller')
  const ui = scenes ? scenes.ui : swift('StartupTests')
  assert(typeof application === 'string' && application && typeof ui === 'string' && ui)
  writeFileSync(join(app, 'RuntimePlayground.swift'), swift('Wire', 'Instruments') + '\n' + application)
  writeFileSync(join(app, 'RuntimeUITests.swift'), swift('Wire') + '\n' +
    ui.replaceAll('__BUILD_SHA__', sha).replaceAll('__TRIAL_COUNT__', String(schedule.trials.length)))
  edit(join(sample, 'App/Info.plist'), data => data.replace('<key>UILaunchScreen</key>',
    '<key>CADisableMinimumFrameDurationOnPhone</key><true/>\n  <key>UILaunchScreen</key>'))
  edit(join(project, 'project.pbxproj'), data => data.replaceAll('dev.domport.playground', appId)
    .replace('lastKnownFileType = text; name = render.js; path = "render.js";',
      'lastKnownFileType = folder; name = Startup; path = "Startup";'))
  edit(join(project, 'xcshareddata/xcschemes/DomportPlayground.xcscheme'), data => data
    .replaceAll('buildConfiguration = "Debug"', 'buildConfiguration = "Release"')
    .replaceAll('Xcode.DebuggerFoundation.Debugger.LLDB', '')
    .replaceAll('Xcode.DebuggerFoundation.Launcher.LLDB', 'Xcode.IDEFoundation.Launcher.PosixSpawn'))
  const staged = join(work, 'contracts/fixtures/Startup')
  mkdirSync(staged)
  if (physical && process.env.DOMPORT_IOS_INSTRUMENTS_DIR) {
    writeFileSync(join(staged, 'capture.enabled'), '1')
  }
  const required = scenes ? scenes.files : ['plan.json','config.json','server.json','stable.dpc',
    ...[1,2,3,4].flatMap(v => ['v' + v + '.dpk', 'card' + v + '.html'])]
  stageInputs(assets, staged, required)

  const derived = join(work, 'derived')
  const destination = physical ? 'generic/platform=iOS' : 'generic/platform=iOS Simulator'
  invoke(work, 'xcodebuild', ['-project', project, '-scheme', 'DomportPlayground', '-configuration', 'Release',
    '-destination', destination, '-derivedDataPath', derived, '-jobs', '1',
    'ARCHS=arm64', 'SWIFT_OPTIMIZATION_LEVEL=-O', 'ENABLE_TESTABILITY=NO', 'ENABLE_CODE_COVERAGE=NO',
    'DOMPORT_BUILD_SHA=' + sha, 'DOMPORT_RUNNER=startup', ...signing, 'build-for-testing'])
  const products = join(derived, 'Build/Products')
  const files = readdirSync(products).filter(name => name.endsWith('.xctestrun'))
  assert.equal(files.length, 1)
  const dir = join(products, physical ? 'Release-iphoneos' : 'Release-iphonesimulator')
  const artifact = join(dir, 'DomportPlayground.app')
  const runner = join(dir, 'DomportUITests-Runner.app')
  for (const file of required) {
    assert.ok(readFileSync(join(artifact, 'Startup', file)).equals(readFileSync(join(assets, file))),
      'Startup fixture was not preserved in the signed build')
  }
  const bundle = file => {
    const task = spawnSync('/usr/libexec/PlistBuddy', ['-c', 'Print :CFBundleIdentifier', join(file, 'Info.plist')])
    assert.equal(task.status, 0)
    return task.stdout.toString().trim()
  }
  assert.equal(bundle(artifact), appId)
  const runnerId = bundle(runner)
  assert.equal(runnerId, appId + '.uitests.xctrunner')
  if (physical && !unsigned) invoke(work, 'codesign', ['--verify', '--strict', '--deep', runner])
  return { artifact, runnerId, xctestrun: join(products, files[0]),
    binary: digest(readFileSync(join(artifact, 'DomportPlayground'))), archive: digest(readFileSync(archive)) }
}
