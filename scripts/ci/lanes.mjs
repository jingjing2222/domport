import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { artifact, digest, matrix, runners, validateMatrix, validateProof } from '../../tests/harness/evidence.mjs'
import { partial } from '../../tests/e2e/full/partial.mjs'
import { inspect, runtimeVersions } from '../../tests/harness/environment.mjs'
import { Blocked, save } from '../../tests/harness/log.mjs'
import { integrationEntry, verifyDevelopment } from './hosted-tasks.mjs'
import { checkReferences, checkWordPress } from '../../tests/harness/services.mjs'

export const tasks = JSON.parse(readFileSync(new URL('./tasks.json', import.meta.url)))
const cargo = (pkg, ...args) => ['cargo', 'test', '--locked', '-p', 'domport-' + pkg, ...args]
const builtins = {
  '@contracts': ['contracts/checks/abi.sh', ['pnpm', 'contracts'], ['contracts/checks/abi.sh']],
  '@core': ['crates/domport-core/tests/base/mod.rs', cargo('core', '--lib', 'dom::tests::')],
  '@vm': ['crates/domport-runtime/tests/vm/main.rs', cargo('runtime', '--test', 'vm')],
  '@codegen': ['tests/codegen/native/verify.mjs',
    ['node', 'tests/codegen/native/verify.mjs', 'typescript'],
    ['node', 'tests/codegen/native/verify.mjs', 'rust']],
  '@harness': ['tests/contracts', ['node', '--test', ...readdirSync('tests/contracts')
    .filter(file => file.endsWith('.test.mjs')).sort().map(file => 'tests/contracts/' + file)]],
  '@ffi': ['crates/domport-ffi', cargo('ffi'), ['contracts/checks/abi.sh']],
  '@registry': ['crates/domport-runtime/tests/extensions/bundle.mjs',
    ['node', 'crates/domport-runtime/tests/extensions/bundle.mjs', '--check'],
    cargo('runtime', '--test', 'extensions'), cargo('ffi', 'extensions')],
  '@bundle': ['examples/web/build.mjs', ['node', 'examples/web/build.mjs', '--check'],
    ['pnpm', 'exec', 'tsc', '-p', 'examples/web'], ['node', '--test', 'tests/bundle/build.test.mjs']],
  '@html': ['tests/html/parser.rs', cargo('core', 'html::'), cargo('runtime', 'loader::')],
  '@css': ['tests/css', cargo('core', 'style::')]
}

export function builtinCommands(entry) {
  assert(Object.hasOwn(builtins, entry), 'Unknown builtin ' + entry)
  return builtins[entry].slice(1).map(argv => [...argv])
}

function ready(task) {
  return existsSync(builtins[task.entry]?.[0] ?? task.entry)
}

export function runArgs(entry, { sha, stage, platform, base, head }, out) {
  const args = ['node', entry, '--stage', stage, '--platform', platform, '--sha', sha, '--out', out]
  if (base) args.push('--base', base)
  if (head) args.push('--head', head)
  return args
}

export async function invokeTask(run, task, required = true) {
  const { id, scope } = task
  const {entry,smoke} = integrationEntry(task,run.summary)
  const { platform, sha } = run.summary
  if (!ready(task)) {
    run.unavailable(id, 'Entry not yet implemented: ' + (builtins[entry]?.[0] ?? entry), 'NOT RUN', required)
    return
  }
  if (scope === 'full') return full(run)
  const replay = id === 'P04' || id === 'P05'
  const host = smoke ? 'development-' + platform : replay ? 'contract-' + platform : scope === 'shared' ? 'shared' : platform
  await run.step(id, host, async ({ exec }) => {
    if (entry in builtins) {
      for (const cmd of builtinCommands(entry)) {
        if (id === 'P06') assert.ok(cmd.length > 2, 'No harness tests')
        const log = join(run.out, id + '.log')
        const offset = readFileSync(log).length
        await exec(cmd)
        if (cmd[0] === 'cargo' && cmd[1] === 'test') {
          const result = readFileSync(log).subarray(offset).toString()
          assert.match(result, /test result: ok\. [1-9]\d* passed;/, 'No Rust tests executed for ' + id)
        }
      }
      return
    }
    const out = join(run.out, id)
    if (replay) {
      if (id === 'P05' && !/^emulator-\d+$/.test(process.env.ANDROID_SERIAL ?? '')) {
        throw new Blocked('A dedicated Android emulator is required')
      }
      await exec([entry, out])
      if (id === 'P04') {
        await exec(['node', 'examples/ios/check-replay.mjs', out, sha])
        return { engine: 'contract', trace: 'P04/mount-trace.json' }
      }
      const { verify } = await import('../../examples/android/verify.mjs')
      const trace = artifact(out, 'trace.jsonl').toString().trim().split('\n').map(line => JSON.parse(line))
      verify(trace, sha)
      return { engine: 'contract', trace: 'P05/trace.jsonl' }
    }
    // An implemented suite with a missing or broken hosted entry must
    // fail. Only absent future work orders can be reported as NOT RUN.
    assert.ok(existsSync(entry),'Missing integration runner '+entry)
    const identity = scope === 'shared' ? { ...run.summary, platform: 'shared' } : run.summary
    await exec(runArgs(entry, identity, out), {timeout: id === 'O06' && !smoke ? 72 * 60 * 60 * 1000 : 60 * 60 * 1000})
    const result = JSON.parse(artifact(out, 'result.json'))
    assert.equal(result.sha, sha, 'Wrong execution SHA for ' + id)
    if (['BLOCKED', 'NOT RUN'].includes(result.status)) throw new Blocked(id + ' ' + result.status)
    assert.equal(result.status, 'PASS')
    if(smoke)verifyDevelopment(result,run.summary)
    const evidence = artifact(out, result.evidence)
    if (id === 'P14' || id === 'P15') {
      validateProof(out, JSON.parse(evidence), {
        sha, platform, stage: run.summary.stage, check: id === 'P14' ? 'render' : 'extensions'
      })
    }
    return { result: id + '/result.json', ...(smoke ? {smoke:true,acceptance:false} : {}) }
  })
}

export async function prepare(run) {
  return run.step('toolchain', 'shared', async ({ exec }) => {
    const tools = runtimeVersions()
    await exec(['pnpm', 'install', '--frozen-lockfile'])
    return tools
  })
}

export async function checkRust(run) {
  return run.step('rust', 'shared', async ({ exec }) => {
    await exec(['cargo', 'fmt', '--all', '--check'])
    await exec(['cargo', 'clippy', '--locked', '--workspace', '--all-targets', '--', '-D', 'warnings'])
  })
}

export async function fast(run) {
  await checkRust(run)
  for (const task of tasks.filter(t => t.scope === 'shared')) {
    await invokeTask(run, task, ['P00', 'P01', 'P02', 'P03', 'P06', 'P07', 'P08', 'P13', 'W01'].includes(task.id))
  }
}

async function buildNative(run, platform) {
  const cwd = resolve('platforms/' + platform)
  await run.step('sdk-build', platform + '-sdk', async ({ exec }) => {
    if (platform === 'ios') {
      const temp = mkdtempSync(join(tmpdir(), 'domport-sdk-'))
      try {
        await exec(['xcodebuild', '-scheme', 'Domport', '-destination', 'generic/platform=iOS',
          '-derivedDataPath', temp, '-jobs', '2', 'CODE_SIGNING_ALLOWED=NO', 'build'], { cwd })
      } finally { rmSync(temp, { recursive: true, force: true }) }
    } else {
      const jar = join(cwd, 'gradle/wrapper/gradle-wrapper.jar')
      assert.equal(digest(readFileSync(jar)), runners.android.gradleWrapperJarSHA256)
      assert.ok(readFileSync(join(cwd, 'gradle/wrapper/gradle-wrapper.properties'), 'utf8')
        .includes('distributionSha256Sum=' + runners.android.gradleDistributionSHA256))
      await exec(['./gradlew', '--no-daemon', '--max-workers', '2',
        ':domport-android:assembleDebug', ':domport-android:testDebugUnitTest'], { cwd })
      const results = join(cwd, 'host/build/test-results/testDebugUnitTest')
      const suites = readdirSync(results).filter(name => name.endsWith('.xml'))
      assert.ok(suites.length, 'Android unit test output missing')
      for (const suite of suites) {
        const xml = readFileSync(join(results, suite), 'utf8')
        for (const field of ['skipped', 'failures', 'errors']) assert.ok(xml.includes(field + '="0"'))
        assert.match(xml, /tests="[1-9]\d*"/)
      }
    }
    return { e2e: 'NOT RUN' }
  })
}

export async function nativePrerequisites(run) {
  const { platform } = run.summary
  let environment
  const available = await run.step('environment', platform, () => {
    environment = inspect(platform)
    return environment
  })
  if (!available) return
  await run.step('mobile-link', platform, async ({ exec }) => {
    const target = platform === 'ios'
      ? ['--target', 'aarch64-apple-ios', '--target', 'aarch64-apple-ios-sim']
      : ['--target', 'aarch64-linux-android']
    await exec(['cargo', 'build', '--locked', '-p', 'domport-runtime', '--example', 'vm-probe', ...target])
    if (existsSync('crates/domport-ffi')) {
      await exec(['cargo', 'build', '--locked', '-p', 'domport-ffi', ...target])
    }
    // The registry executables (including JNI) run on the build host.
    await exec(['node', 'tests/codegen/native/verify.mjs', platform === 'ios' ? 'swift' : 'kotlin'],
      { env: { IPHONEOS_DEPLOYMENT_TARGET: undefined } })
  })
  await buildNative(run, platform)
  return environment
}

export async function integration(run) {
  const { platform } = run.summary
  const environment = await nativePrerequisites(run)
  if (!environment) return
  for (const task of tasks.filter(t => [platform, 'both'].includes(t.scope))) {
    if (task.id === 'P04' && !environment.pinnedSimulator) {
      run.unavailable(task.id, 'Pinned iOS simulator runtime unavailable', 'BLOCKED')
    } else if (task.id === 'P05' && !environment.emulator) {
      run.unavailable(task.id, 'No dedicated Android emulator attached', 'BLOCKED')
    } else {
      await invokeTask(run, task, ['P04', 'P05'].includes(task.id))
    }
  }
}

export async function services(run, service) {
  if (service !== 'wordpress') {
    await run.step('loadingOrder', 'reference-smoke', checkReferences)
    if (existsSync('tests/bundle/browser.test.mjs')) {
      await run.step('web-bundle', 'reference-browser', ({ exec }) =>
        exec(['node', '--test', 'tests/bundle/browser.test.mjs']))
    }
  }
  if (service !== 'references') await run.step('wordpress', 'service-smoke', checkWordPress)
}

export function pendingMatrix(context, status, reason) {
  const { sha, stage, platform, head, base } = context
  const pending = () => ({ sha, status, evidence: 'events.jsonl', reason })
  const checks = Object.fromEntries(matrix.checks.map(check => [check, pending()]))
  checks.wordpress.cases = Object.fromEntries(matrix.wordpressCases.map(name =>
    [name, { ...pending(), modes: Object.fromEntries(matrix.wordpressModes.map(mode => [mode, pending()])) }]))
  return { sha, stage, platform, head, base, checks }
}

export function archive(run, report) {
  save(join(run.out, 'matrix.json'), report)
  for (const check of ['wordpress', 'loadingOrder', 'ota', 'startup']) {
    save(join(run.out, check + '.json'), report.checks[check])
  }
}

export async function full(run) {
  const { stage, platform } = run.summary
  const runner = tasks.find(task => task.id === (stage === 'w13' ? 'W13' : 'P16'))
  const out = join(run.out, 'execution')
  let report, interrupted
  const complete = await run.step(runner.id, 'native-' + platform, async ({ exec, write }) => {
    if (!ready(runner)) throw new Blocked('Missing full suite ' + runner.entry)
    write('Device and toolchain checks are recorded separately for each workload.\n')
    // The frozen startup matrix alone includes 6,930 trials with a
    // five-second settlement interval on each physical device.
    try {
      await exec(runArgs(runner.entry, run.summary, out), { timeout: 7 * 24 * 60 * 60 * 1000 })
    } catch (error) {
      if (existsSync(join(out, 'result.json'))) {
        const captured = JSON.parse(artifact(out, 'result.json'))
        const status = partial(out, captured, run.summary)
        interrupted = captured
        if (error.exit === 2 && status !== 'FAIL') throw new Blocked('Incomplete physical or software coverage')
      }
      throw error
    }
    report = JSON.parse(artifact(out, 'result.json'))
    const inputs = validateMatrix(out, report, run.summary)
    return { stage, platform, inputs, result: 'execution/result.json' }
  })
  if (!complete) {
    const step = run.summary.steps.at(-1)
    report = interrupted ?? pendingMatrix(run.summary, step.status, step.reason)
  }
  archive(run, report)
}

export async function mobile(run) {
  const checks = {
    'P07-paired': 'crates/domport-ffi/tests/surface/mobile.sh',
    'P08-paired': 'crates/domport-ffi/src/extensions/mobile.sh',
    'P13-paired': 'tests/bundle/mobile.sh'
  }
  for (const [id, entry] of Object.entries(checks)) {
    if (run.summary.id && !id.startsWith(run.summary.id + '-')) continue
    if (!existsSync(entry)) {
      run.unavailable(id, 'Missing ' + entry, 'NOT RUN', true)
      continue
    }
    await run.step(id, 'paired-arm64', async ({ exec }) => {
      if (!process.env.DOMPORT_SIMULATOR || !inspect('ios').pinnedSimulator ||
        !inspect('android').pinnedEmulator) throw new Blocked('Both isolated arm64 test devices are required')
      await exec([entry])
    })
  }
}
