import assert from 'node:assert/strict'
import { isAbsolute, join } from 'node:path'
import { builtinCommands, runArgs } from '../../../scripts/ci/lanes.mjs'
import { artifact, digest } from '../../harness/evidence.mjs'
import { direct, hardware } from './schedule.mjs'
import { standardsEntries } from './standards.mjs'

const generation = [['node', 'contracts/codegen/main.mjs', 'all', '--check'],
  ['node', 'examples/web/build.mjs', '--check']]
const shared = {
  toolchain: [['pnpm', 'install', '--frozen-lockfile']],
  rust: [['cargo', 'fmt', '--all', '--check'],
    ['cargo', 'clippy', '--locked', '--workspace', '--all-targets', '--', '-D', 'warnings']],
  workspace: [['cargo', 'test', '--workspace', '--locked'],
    ['cargo', 'test', '--workspace', '--all-features', '--locked'],
    ['cargo', 'clippy', '--locked', '--workspace', '--all-targets', '--all-features', '--', '-D', 'warnings']],
  generation: [...generation, ...generation]
}

export function expectedCommands(summary, row) {
  const { id, commands } = row
  const { platform, invocation, sha, stage } = summary
  const ios = platform === 'ios'
  const root = invocation[invocation.indexOf('--out') + 1]
  assert(isAbsolute(root), 'Missing execution directory')
  const dir = join(root, id)
  if (Object.hasOwn(shared, id)) return shared[id]
  if (id === 'environment' || id === 'remote' || hardware.includes(id)) return []
  if (id === 'arm64') return [['bash', 'tests/e2e/full/arm64.sh', platform, dir]]
  if (id === 'mobile-link') {
    const targets = ios ? ['--target', 'aarch64-apple-ios', '--target', 'aarch64-apple-ios-sim']
      : ['--target', 'aarch64-linux-android']
    return [['cargo', 'build', '--locked', '-p', 'domport-runtime', '--example', 'vm-probe', ...targets],
      ['cargo', 'build', '--locked', '-p', 'domport-ffi', ...targets],
      ['node', 'tests/codegen/native/verify.mjs', ios ? 'swift' : 'kotlin']]
  }
  if (id === 'sdk-build') {
    if (!ios) return [['./gradlew', '--no-daemon', '--max-workers', '2',
      ':domport-android:assembleDebug', ':domport-android:testDebugUnitTest']]
    const temp = commands[0]?.[6]
    assert.match(temp, /^\/.*\/domport-sdk-[a-zA-Z0-9]{6}$/)
    return [['xcodebuild', '-scheme', 'Domport', '-destination', 'generic/platform=iOS',
      '-derivedDataPath', temp, '-jobs', '2', 'CODE_SIGNING_ALLOWED=NO', 'build']]
  }
  if (Object.hasOwn(standardsEntries, id)) {
    const args = commands[0] ?? []
    const sources = args[args.indexOf('--sources') + 1]
    assert(isAbsolute(sources))
    return [['node', standardsEntries[id], '--stage', stage, '--platform', platform, '--sha', sha,
      '--out', dir, '--sources', sources, ...(args.at(-1) === '--offline' ? ['--offline'] : [])]]
  }
  const task = direct(platform).find(t => t.id === id)
  assert(task, 'Unknown direct execution ' + id)
  const { entry, scope } = task
  if (entry.startsWith('@')) return builtinCommands(entry)
  if (id === 'P04') return [[entry, dir], ['node', 'examples/ios/check-replay.mjs', dir, sha]]
  if (id === 'P05') return [[entry, dir]]
  return [runArgs(entry, scope === 'shared' ? { ...summary, platform: 'shared' } : summary, dir)]
}

export function checkCommands(out, summary, row) {
  const { id, commands, completions = [] } = row
  assert.deepEqual(commands, expectedCommands(summary, row), 'Unexpected command sequence ' + id)
  assert.equal(completions.length, commands.length, 'Missing command completion ' + id)
  const raw = artifact(out, id + '.log')
  let previous = 0
  for (const [index, argv] of commands.entries()) {
    const record = completions[index]
    assert.equal(record.index, index)
    assert.equal(record.exit, 0)
    assert(Number.isSafeInteger(record.start) && record.start >= previous)
    assert(Number.isSafeInteger(record.length) && record.length > 0)
    previous = record.start + record.length
    assert(previous <= raw.length)
    const bytes = raw.subarray(record.start, previous)
    assert.equal(digest(bytes), record.sha256)
    const block = bytes.toString()
    assert(block.startsWith('$ ' + argv.join(' ') + '\n'), 'Command does not match output ' + id)
    if (argv[0] === 'cargo' && argv[1] === 'test') {
      assert.match(block, /^test result: ok\. [1-9]\d* passed; 0 failed; 0 ignored;/m, 'No Rust tests for ' + id)
      assert.doesNotMatch(block, /^test result: (?:FAILED|.*\b[1-9]\d* (?:ignored|failed);)/m)
    }
    if (id === 'P06') {
      assert.match(block, /^(?:ℹ|#) pass [1-9]\d*\s*$/m)
      assert.match(block, /^(?:ℹ|#) fail 0\s*$/m)
    }
  }
  return completions
}
