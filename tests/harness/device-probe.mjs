// Build-only. This command cannot provision, sign an iOS bundle, install an
// application, modify keyboard settings or certify a physical interaction.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  closeSync, copyFileSync, cpSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const root = fileURLToPath(new URL('../../', import.meta.url))
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim()
const hash = bytes => createHash('sha256').update(bytes).digest('hex')

export function buildDevice(suite) {
  process.chdir(root)
  const flag = new Map([['ime', 'Ime'], ['accessibility', 'Accessibility']]).get(suite)
  assert(flag, 'Unknown device probe')
  const { values: { out, platform, sha } } = parseArgs({ options:
    Object.fromEntries(['platform', 'out', 'sha'].map(key => [key, { type: 'string' }])) })
  assert.equal(sha, git('rev-parse', 'HEAD'))
  assert.equal(git('status', '--porcelain', '--untracked-files=no'), '', 'Dirty tracked source')
  assert(isAbsolute(out) && ['ios', 'android'].includes(platform))
  mkdirSync(dirname(out), { recursive: true })
  mkdirSync(out)
  const source = join('tests', suite, 'assets/fixture.js')
  const digest = hash(readFileSync(source))
  const log = openSync(join(out, 'build.log'), 'wx')
  function run(cwd, program, args) {
    writeFileSync(log, JSON.stringify([program, ...args]) + '\n')
    execFileSync(program, args, { cwd, stdio: ['ignore', log, log], timeout: 900000 })
  }
  const work = mkdtempSync(join(tmpdir(), 'domport-' + suite + '-device-'))
  try {
    let artifact, binary
    if (platform === 'ios') {
      for (const path of ['platforms/ios', 'examples/ios', 'contracts/fixtures',
        'examples/web/assets/extensions', 'generated/extensions/ios']) {
        cpSync(path, join(work, path), { recursive: true, filter: file =>
          !['.build', '.swiftpm', 'xcuserdata', 'DomportCore.xcframework'].includes(basename(file)) })
      }
      for (const file of ['RuntimePlayground.swift', 'RuntimeUITests.swift']) {
        copyFileSync(join('tests', suite, 'ios', file), join(work, 'platforms/ios/RuntimeTests/App', file))
      }
      copyFileSync(source, join(work, 'contracts/fixtures/render.js'))
      run(root, 'platforms/ios/Runtime/build-xcframework.sh',
        [join(work, 'platforms/ios/Runtime/DomportCore.xcframework')])
      run(work, 'xcodebuild', ['-project', 'examples/ios/DomportPlayground.xcodeproj',
        '-scheme', 'DomportPlayground', '-configuration', 'Debug', '-destination', 'generic/platform=iOS',
        '-derivedDataPath', join(work, 'derived'), '-jobs', '2',
        'SWIFT_ACTIVE_COMPILATION_CONDITIONS=$(inherited) DOMPORT_RUNTIME',
        'PRODUCT_BUNDLE_IDENTIFIER=dev.domport.' + suite + 'probe', 'CODE_SIGNING_ALLOWED=NO',
        'DOMPORT_BUILD_SHA=' + sha, 'DOMPORT_RUNNER=physical-review', 'build'])
      artifact = 'DomportPlayground.app'
      const app = join(out, artifact)
      cpSync(join(work, 'derived/Build/Products/Debug-iphoneos', artifact), app, { recursive: true })
      assert.equal(hash(readFileSync(join(app, 'render.js'))), digest)
      const path = join(app, 'DomportPlayground')
      assert.equal(execFileSync('lipo', ['-archs', path], { encoding: 'utf8' }).trim(), 'arm64')
      binary = hash(readFileSync(path))
    } else {
      run(root, 'platforms/android/gradlew', ['-p', 'platforms/android', '--no-daemon', '--max-workers=2',
        '-PdomportAbi=arm64-v8a', '-PdomportBuildSha=' + sha, '-Pdomport' + flag + 'Probe', ':playground:assembleDebug'])
      artifact = suite + '-probe.apk'
      const apk = join(out, artifact)
      copyFileSync('examples/android/build/outputs/apk/debug/playground-debug.apk', apk)
      assert.equal(hash(execFileSync('unzip', ['-p', apk, 'assets/fixture.js'])), digest)
      assert(execFileSync('unzip', ['-Z1', apk], { encoding: 'utf8' }).includes('lib/arm64-v8a/libdomport_android.so'))
      binary = hash(readFileSync(apk))
    }
    const report = { sha, platform, artifact, binary, digest, architecture: 'arm64',
      installed: false, physicalObservation: 'NOT RUN' }
    writeFileSync(join(out, 'build.json'), JSON.stringify(report, null, 2) + '\n')
    console.log(report)
  } finally {
    closeSync(log)
    rmSync(work, { recursive: true, force: true })
  }
}
