import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { digest } from '../../../tests/harness/evidence.mjs'
import { json, withSimulator } from '../RuntimeTests/simulator.mjs'
import { decode, proofFor, verifyScenarios } from './verify.mjs'

// Build an optimized device object from the package source inventory.
// Generated protocol declarations stay available, the test implementation must disappear.
function verifyDeviceBuild({ project, out }) {
  const cwd = join(project, 'platforms/ios')
  const description = JSON.parse(execFileSync('swift', ['package', 'describe', '--type', 'json'], { cwd }))
  const files = description.targets.find(t => t.name === 'Domport').sources
  const output = join(dirname(project), 'Domport.o')
  execFileSync('xcrun', ['--sdk', 'iphoneos', 'swiftc', '-target', 'arm64-apple-ios16.0',
    '-swift-version', '6', '-parse-as-library', '-module-name', 'Domport', '-O', '-whole-module-optimization',
    '-I', 'Runtime/DomportCore.xcframework/ios-arm64/Headers', '-emit-object', ...files, '-o', output],
  { cwd, timeout: 300000 })
  const mangled = execFileSync('xcrun', ['nm', '-j', output], { maxBuffer: 16 << 20 })
  const symbols = execFileSync('xcrun', ['swift-demangle'], { input: mangled, encoding: 'utf8', maxBuffer: 32 << 20 })
  assert.match(symbols, /_OBJC_CLASS_\$_UISelectionFeedbackGenerator\b/)
  assert.match(symbols, /Domport\.UIKitExtensions\.submit\(/)
  assert.doesNotMatch(symbols, /\(IosProbe in |IosProbe\.ping/)
  writeFileSync(join(out, 'device-symbols.txt'), symbols.split('\n')
    .filter(s => /SelectionFeedback|HapticsSpec|IosProbe|UIKitExtensions/.test(s)).join('\n') + '\n')
  return digest(readFileSync(output))
}

function validateRegistration(input, { out, project }) {
  const scratch = dirname(project)
  const cargo = execFileSync('cargo', ['build', '--locked', '--lib', '-p', 'domport-core',
    '--features', 'test-ports', '--message-format=json'], {
    encoding: 'utf8', timeout: 900000, maxBuffer: 32 << 20,
    env: { ...process.env, CARGO_TARGET_DIR: process.env.CARGO_TARGET_DIR || join(scratch, 'target'),
      CARGO_BUILD_JOBS: '2' }
  })
  const artifact = cargo.trim().split('\n').map(line => JSON.parse(line))
    .find(row => row.reason === 'compiler-artifact' && row.target.name === 'domport_core')
  const library = artifact.filenames.find(n => n.endsWith('.rlib'))
  const validator = join(scratch, 'registry-check')
  execFileSync('rustc', ['--edition=2024', '-Dwarnings', 'platforms/ios/ExtensionTests/verify_registry.rs',
    '--extern', 'domport_core=' + library, '-L', 'dependency=' + join(dirname(library), 'deps'), '-o', validator])
  writeFileSync(join(out, 'registrations.tsv'), input)
  const replay = execFileSync(validator, [], { input, encoding: 'utf8' })
  writeFileSync(join(out, 'contract.log'), replay)
  console.log(replay.trim())
}

withSimulator('P11', context => {
  const { project, out, runner, sha, test } = context
  const generated = readFileSync('generated/extensions/ios/DomportExtensions.swift')
  const source = readFileSync(join(project, 'platforms/ios/Extensions/DomportExtensions.swift'))
  assert(source.equals(generated), 'A different registry was compiled')
  json(join(project, 'native-run.json'), { sha, runner, capture: 'extensions' })
  for (const file of ['app.js', 'domport.requires.json']) {
    copyFileSync(join(project, 'examples/web/assets/extensions', file), join(out, file))
  }
  const { device, names } = test('extension', [
    'swiftProvidersRunTheSharedExtensionBundle',
    'uikitRejectsForeignAndMalformedRequestsBeforeInvokingTheGenerator',
    'policyChangeDuringDispatchCancelsBeforeTheSideEffect',
    'revokeCancelsPendingCallsAndSuppressesLateReplies',
    'replacementIsolatesOrdinaryScriptsFromNativeProviders'
  ])
  const trace = join(out, 'extension-events.jsonl')
  copyFileSync(join(project, 'extension-events.jsonl'), trace)
  const raw = readFileSync(trace, 'utf8')
  const events = decode(raw, device, context)
  // Reproduce the lost cancel event from the hosted revoke scenario.
  // Reject a genuine omission, a repeated record and partial writes.
  const lines = raw.split('\n')
  const cancel = events.findIndex(row => row.type === 'cancel' && row.data.scenario === 'revoke')
  assert(cancel > 0)
  for (const broken of [lines.toSpliced(cancel, 1).join('\n'),
    lines.toSpliced(cancel, 0, lines[cancel]).join('\n'), raw.slice(0, -1)]) {
    assert.throws(() => decode(broken, device, context))
  }
  json(join(out, 'extension-trace.json'), events)
  const registrations = verifyScenarios(events, readFileSync(join(out, 'domport.requires.json')), out)
  validateRegistration(registrations, context)
  const deviceObject = verifyDeviceBuild(context)
  const proof = proofFor(events, context)
  console.log('UIKit generated dispatch', proof.input.sha256, events.length, 'observations')
  return {
    device: device.modelName, osBuild: proof.osBuild, abi: device.architecture, generated: digest(generated), deviceObject,
    tests: names, rawTrace: { path: 'extension-events.jsonl', sha256: digest(raw) }, trace: proof.trace.path, proof: 'proof.json', physicalObservation: proof.physicalObservation
  }
})
