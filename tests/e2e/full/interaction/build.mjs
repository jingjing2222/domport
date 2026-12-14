import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { closeSync, copyFileSync, cpSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { folder, root, sha256 } from './assets.mjs'
import { iosSigning } from '../devices/index.mjs'

export function iosController() {
  return ['RuntimePlayground', 'Editing', 'Reader']
    .map(file => readFileSync(join(folder, 'ios', file + '.swift'), 'utf8')).join('\n')
}

// Build in private scratch. Signing arguments, provisioning files and all
// compiler logs remain local and are never part of an interaction proof.
export function build({ platform, plan, work, simulator = false, unsigned = false }) {
  const encoded = Buffer.from(JSON.stringify(plan))
  const local = (cwd, tool, args) => {
    const log = openSync(join(work, 'build.log'), 'a', 0o600)
    try {
      const result = spawnSync(tool, args, { cwd, stdio: ['ignore', log, log], timeout: 1800000 })
      assert.equal(result.status, 0, 'Failed to build the interaction application')
    } finally { closeSync(log) }
  }
  if (platform === 'android') {
    const assets = join(work, 'assets')
    mkdirSync(assets)
    writeFileSync(join(assets, 'interaction.json'), encoded)
    local(root, 'platforms/android/gradlew', ['-p', 'platforms/android', '--max-workers=2',
      '-PdomportAbi=arm64-v8a', '-PdomportBuildSha=' + plan.sha,
      '-PdomportInteractionId=' + plan.appId, '-PdomportInteractionProbe=' + assets, ':playground:assembleDebug'])
    const artifact = join(work, 'interaction.apk')
    copyFileSync(join(root, 'examples/android/build/outputs/apk/debug/playground-debug.apk'), artifact)
    const input = spawnSync('unzip', ['-p', artifact, 'assets/interaction.json'])
    assert(input.status === 0 && input.stdout.equals(encoded), 'Android fixture mismatch')
    const files = spawnSync('unzip', ['-Z1', artifact])
    assert(files.status === 0 && files.stdout.toString().includes('lib/arm64-v8a/libdomport_android.so'))
    return { artifact, binary: sha256(readFileSync(artifact)), activity: 'dev.domport.example.MainActivity' }
  }
  assert.equal(platform, 'ios')
  const signing = simulator || unsigned ? ['CODE_SIGNING_ALLOWED=NO'] : iosSigning()
  for (const path of ['platforms/ios', 'examples/ios', 'contracts/fixtures',
    'examples/web/assets/extensions', 'generated/extensions/ios']) {
    cpSync(join(root, path), join(work, path), { recursive: true, filter: file =>
      !['.build', '.swiftpm', 'xcuserdata', 'DomportCore.xcframework'].includes(basename(file)) })
  }
  const swift = iosController()
  writeFileSync(join(work, 'platforms/ios/RuntimeTests/App/RuntimePlayground.swift'), swift)
  writeFileSync(join(work, 'contracts/fixtures/render.js'), encoded)
  local(root, 'platforms/ios/Runtime/build-xcframework.sh',
    [join(work, 'platforms/ios/Runtime/DomportCore.xcframework')])
  local(work, 'xcodebuild', ['-project', 'examples/ios/DomportPlayground.xcodeproj',
    '-scheme', 'DomportPlayground', '-configuration', 'Debug', '-destination',
    simulator ? 'generic/platform=iOS Simulator' : 'generic/platform=iOS',
    '-derivedDataPath', join(work, 'derived'), '-jobs', '2',
    'SWIFT_ACTIVE_COMPILATION_CONDITIONS=$(inherited) DOMPORT_RUNTIME',
    'PRODUCT_BUNDLE_IDENTIFIER=' + plan.appId, ...signing, 'ARCHS=arm64',
    'DOMPORT_BUILD_SHA=' + plan.sha, 'DOMPORT_RUNNER=physical-review', 'build'])
  const artifact = join(work, 'derived/Build/Products',
    simulator ? 'Debug-iphonesimulator' : 'Debug-iphoneos', 'DomportPlayground.app')
  assert(readFileSync(join(artifact, 'render.js')).equals(encoded), 'iOS fixture mismatch')
  const executable = join(artifact, 'DomportPlayground')
  const core = join(artifact, 'DomportPlayground.debug.dylib')
  const binary = sha256(Buffer.concat([readFileSync(executable), readFileSync(core)]))
  return { artifact, binary }
}
