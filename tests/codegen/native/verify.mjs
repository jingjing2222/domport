import { execFileSync } from 'node:child_process'
import {
  copyFileSync, existsSync, globSync, mkdirSync, mkdtempSync, readFileSync,
  rmSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { compile, discover } from '../../../packages/codegen/src/native/index.mjs'
import { fixture, root } from './helpers.mjs'

const scratch = mkdtempSync(join(tmpdir(), 'domport-bindings-'))
const host = join(root, 'tests/codegen/native/host')
const generated = join(root, 'generated/extensions')
const example = join(scratch, 'generated/extensions')
const mobile = process.argv[2] === 'mobile'
const target = mobile ? 'all' : process.argv[2] ?? 'all'
if (!['all', 'rust', 'kotlin', 'swift', 'typescript'].includes(target)) throw Error('Unknown target ' + target)
const run = (executable, args) => execFileSync(executable, args, { cwd: root, stdio: 'inherit' })
const node = args => run(process.execPath, args)
const file = (path, contents) => {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, contents)
}

function typescript() {
  const pkg = join(scratch, 'node_modules/@domport')
  mkdirSync(pkg, { recursive: true })
  for (const entry of ['client', 'ios', 'android', 'haptics']) {
    symlinkSync(join(root, 'packages', entry), join(pkg, entry), 'dir')
  }
  file(join(scratch, 'package.json'), '{"type":"module"}\n')
  const dir = join(scratch, 'packages/fixtures')
  copyFileSync(join(root, 'contracts/fixtures/extensions.ts'), join(dir, 'extensions.ts'))
  copyFileSync(join(root, 'tests/codegen/native/fixtures/client-check.ts'), join(dir, 'client-check.ts'))
  node(['node_modules/typescript/bin/tsc', '--noEmit', '--strict', '--exactOptionalPropertyTypes',
    '--module', 'NodeNext', '--target', 'ES2022', join(dir, 'client-check.ts'), join(dir, 'extensions.ts'),
    ...discover(root).map(s => s.path)])
  console.log('PASS TypeScript original contracts, client types, portable extension fixture and invalid calls')
}

function rust() {
  const library = (src, name) => {
    const out = join(scratch, 'lib' + name + '.rlib')
    run('rustc', ['--edition=2024', '-Dwarnings', '--crate-type=rlib', '--crate-name', name,
      join(src, 'rust/mod.rs'), '-o', out])
    return out
  }
  library(generated, 'domport_extensions')
  const linked = library(example, 'extension_fixture')
  const bin = join(scratch, 'rust-host')
  run('rustc', ['--edition=2024', '-Dwarnings', '--extern', 'extension_fixture=' + linked,
    join(host, 'main.rs'), '-o', bin])
  run(bin, [])
}

function swift() {
  const flags = ['-swift-version', '6', '-warnings-as-errors', '-parse-as-library']
  const xcode = '/Applications/Xcode.app/Contents/Developer'
  if (process.platform === 'darwin' && existsSync(xcode)) process.env.DEVELOPER_DIR ??= xcode
  run('swiftc', [...flags, '-emit-module', '-module-name', 'DomportExtensions',
    join(generated, 'ios/DomportExtensions.swift'), '-emit-module-path', join(scratch, 'DomportExtensions.swiftmodule')])
  if (mobile) {
    for (const sdk of ['iphoneos', 'iphonesimulator']) {
      const platform = execFileSync('xcrun', ['--sdk', sdk, '--show-sdk-path'], { encoding: 'utf8' }).trim()
      const triple = 'arm64-apple-ios16.0' + (sdk === 'iphonesimulator' ? '-simulator' : '')
      run('xcrun', ['--sdk', sdk, 'swiftc', ...flags, '-sdk', platform, '-target', triple,
        '-module-name', 'DomportExtensions', '-emit-module', '-emit-module-path',
        join(scratch, sdk + '.swiftmodule'), join(generated, 'ios/DomportExtensions.swift')])
      console.log('PASS Swift module compiled for', triple)
    }
  }
  const bin = join(scratch, 'swift-host')
  run('swiftc', [...flags, join(example, 'ios/DomportExtensions.swift'), join(host, 'Main.swift'), '-o', bin])
  run(bin, [])
}

// Use the same pinned JVM compiler as the Android build. On a fresh runner,
// resolve the compiler through the project's checksum-verified Gradle wrapper.
function compilerClasspath() {
  const cache = join(process.env.GRADLE_USER_HOME ?? join(homedir(), '.gradle'), 'caches/modules-2/files-2.1')
  const artifacts = [
    ['org.jetbrains.kotlin', 'kotlin-compiler-embeddable', '2.2.0'],
    ['org.jetbrains.kotlin', 'kotlin-stdlib', '2.2.0'],
    ['org.jetbrains.kotlin', 'kotlin-script-runtime', '2.2.0'],
    ['org.jetbrains.kotlin', 'kotlin-daemon-embeddable', '2.2.0'],
    ['org.jetbrains.kotlin', 'kotlin-reflect', '1.6.10'],
    ['org.jetbrains.kotlinx', 'kotlinx-coroutines-core-jvm', '1.8.0'],
    ['org.jetbrains', 'annotations', '13.0'],
  ]
  const cached = artifacts.map(([org, name, version]) =>
    globSync(join(cache, org, name, version, '*', name + '-' + version + '.jar'))[0])
  if (cached.every(Boolean)) return cached
  const project = join(scratch, 'kotlin')
  file(join(project, 'settings.gradle'), "rootProject.name = 'domport-codegen-test'\n")
  file(join(project, 'build.gradle'), `repositories { mavenCentral() }
configurations { compiler }
dependencies {
${artifacts.map(entry => "    compiler '" + entry.join(':') + "'").join('\n')}
}
tasks.register('compilerClasspath') {
    doLast { file('classpath').text = configurations.compiler.asPath }
}
`)
  const wrapper = ['platforms/android/gradlew', 'scaffolds/platforms/android/gradlew']
    .map(p => join(root, p)).find(p => existsSync(p))
  if (!wrapper) throw Error('Missing Android Gradle wrapper')
  run(wrapper, ['-q', '--project-dir', project, 'compilerClasspath'])
  return readFileSync(join(project, 'classpath'), 'utf8').split(delimiter)
}

function kotlin() {
  const home = process.env.JAVA_HOME
  if (!home) throw Error('Set JAVA_HOME to JDK 17 with JNI headers')
  const java = join(home, 'bin/java')
  const cp = compilerClasspath()
  const stdlib = cp.find(p => p.endsWith('/kotlin-stdlib-2.2.0.jar'))
  if (!stdlib) throw Error('Kotlin 2.2.0 standard library not found')
  const compiler = ['-cp', cp.join(delimiter), 'org.jetbrains.kotlin.cli.jvm.K2JVMCompiler',
    '-jvm-target', '17', '-Werror', '-no-reflect', '-no-stdlib', '-classpath', stdlib]
  run(java, [...compiler, '-d', join(scratch, 'bindings.jar'), join(generated, 'android/DomportExtensions.kt')])
  if (mobile) {
    const sdk = process.env.ANDROID_HOME ?? process.env.ANDROID_SDK_ROOT
    if (!sdk) throw Error('Set ANDROID_HOME to the API 36 SDK including NDK 27.1.12297006')
    const out = join(scratch, 'android')
    mkdirSync(out)
    run(join(sdk, 'build-tools/36.0.0/d8'), ['--min-api', '24', '--lib', join(sdk, 'platforms/android-36/android.jar'),
      '--classpath', stdlib, '--output', out, join(scratch, 'bindings.jar')])
    if (!readFileSync(join(out, 'classes.dex')).subarray(0, 4).equals(Buffer.from('dex\n'))) {
      throw Error('Missing Android bytecode')
    }
    const ndk = join(sdk, 'ndk/27.1.12297006/toolchains/llvm/prebuilt')
    const clang = globSync(join(ndk, '*', 'bin/aarch64-linux-android24-clang'))[0]
    if (!clang) throw Error('Missing Android arm64 Clang')
    run(clang, ['-std=c11', '-Wall', '-Wextra', '-Werror', '-fPIC', '-shared',
      '-I' + join(generated, 'android'), join(host, 'JniCheck.c'), '-o', join(out, 'libcheck.so')])
    console.log('PASS Android API 24+ DEX and arm64-v8a JNI compilation')
  }
  const jar = join(scratch, 'host.jar')
  run(java, [...compiler, '-d', jar, join(example, 'android/DomportExtensions.kt'), join(host, 'Main.kt')])
  const apple = process.platform === 'darwin'
  const lib = join(scratch, apple ? 'libcheck.dylib' : 'libcheck.so')
  run('cc', ['-std=c11', '-Wall', '-Wextra', '-Werror', '-fPIC', apple ? '-dynamiclib' : '-shared',
    '-I' + join(home, 'include'), '-I' + join(home, 'include', apple ? 'darwin' : 'linux'),
    '-I' + join(generated, 'android'), join(host, 'JniCheck.c'), '-o', lib])
  run(java, ['-Xcheck:jni', '-cp', [jar, stdlib].join(delimiter), 'checks.MainKt', lib])
}

try {
  node(['contracts/codegen/main.mjs', 'native', '--check'])
  node(['--test', ...globSync('tests/codegen/native/*.test.mjs', { cwd: root }).sort()])
  const { outputs } = compile([...discover(root), fixture(), fixture('live-activities')])
  for (const [path, data] of outputs) file(join(scratch, path), data)
  for (const [name, check] of Object.entries({ typescript, rust, swift, kotlin })) {
    if (target === 'all' || target === name) check()
  }
} finally {
  rmSync(scratch, { recursive: true, force: true })
}
