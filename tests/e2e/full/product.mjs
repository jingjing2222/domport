import assert from 'node:assert/strict'
import { join } from 'node:path'
import { names } from '../../../examples/frameworks/build.mjs'
import { rejectAlteredEvidence } from '../../cli/altered.mjs'
import { validate as verifyCLI } from '../../../packages/cli/results.js'
import { artifact, digest, fixtures, runners, validateObservation, validateProof } from '../../harness/evidence.mjs'
import { checkNative, normalized } from '../../frameworks/checks.mjs'
import { verify as verifyNavigation } from '../../url/hosts/verify.mjs'
import { verify as verifySource } from '../../ota/source/hosts/verify.mjs'
import { checkRegistered } from '../../ota/activation/check.mjs'
import { aggregate, attach, checked, context, read, ref, stepRecord } from './receipts.mjs'

const pieces = value => JSON.parse(JSON.stringify(value))
const ordered = (value, fields) => Object.fromEntries(fields.map(field => [field, value[field]]))

function current(record, { sha, stage, platform }) {
  assert.equal(record.sha, sha)
  assert.equal(record.stage, stage)
  assert.equal(record.platform, platform)
  assert(!record.smoke && !record.fallback)
}

function subject(event, source, physical = false) {
  const fields = ['runner', 'device', 'osBuild', 'adapter', 'origin', 'surfaceId', 'generation', 'elementId', 'requestId']
  return { ...ordered(event, fields), source, physical }
}

export function fromProof(options, check, accept) {
  const { out, report } = options
  const cell = report.checks[check]
  assert.equal(cell.status, 'PASS', check)
  const proof = read(out, cell.evidence)
  validateProof(out, proof, context(options, check))
  const event = JSON.parse(checked(out, proof.trace)).find(accept)
  assert(event, 'Missing native event in ' + check)
  return subject(event, proof.trace, proof.physical)
}

// RN includes the disposable simulator UDID or emulator port in its runner
// label. Keep it in the raw observation. Resolve the pinned model only after
// verifying both the complete label and the actual OS build.
function registered(options, metadata, verified, file) {
  const { platform, sha } = options
  assert.equal(metadata.platform, platform)
  assert.equal(metadata.sha, sha)
  const pin = platform === 'ios' ? runners.ios.simulator :
    runners.android.avdImages.find(item => item.fingerprint === metadata.osBuild)
  assert(pin)
  assert.equal(metadata.osBuild, pin.build ?? pin.fingerprint)
  const prefix = pin.model + ' '
  assert(metadata.device.startsWith(prefix))
  assert.match(metadata.device.slice(prefix.length), platform === 'ios'
    ? /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i : /^emulator-[0-9]+$/)
  for (const row of verified.observations)
    validateObservation(row, { ...metadata, adapter: 'rn-' + platform })
  const event = verified.observations.find(row => row.type === 'tap')
  assert(event)
  return { ...subject(event, file), device: pin.model }
}

export function reviewFrameworks(out, identity) {
  const root = join(out, 'W06')
  const receipt = read(root, 'observations.json')
  current(receipt, identity)
  assert.deepEqual(Object.keys(receipt.traces).sort(), [...names].sort())
  const manifest = read(root, 'references/assets/assets.json')
  assert.deepEqual(Object.keys(manifest).sort(), [...names].sort())
  assert.equal(receipt.references, 'references/references.json')
  const observed = read(root, receipt.references)
  const comparisons = {}
  for (const name of names) {
    const bytes = artifact(root, 'references/assets/' + name + '.json')
    const source = JSON.parse(bytes)
    assert.equal(source.name, name)
    assert.equal(digest(bytes), manifest[name].digest, name + ' asset')
    for (const [file, hash] of Object.entries(manifest[name].hashes))
      assert.equal(digest(source.files[file]), hash)
    checkNative(receipt.traces[name], { ...source, ...manifest[name] }, observed)
    const report = normalized(observed.chromium[name].report)
    assert.deepEqual(report, normalized(observed.webkit[name].report), name + ' reference divergence')
    comparisons[name] = { ...manifest[name], report }
  }
  return comparisons
}

export function build(options) {
  const { out } = options
  const capture = fromProof(options, 'render', e => e.type === 'render-first')
  const input = ref(out, 'P14/native/render.js')
  assert.equal(input.sha256, fixtures['render.js'])
  const supporting = {
    P00: ['toolchain', 'rust', 'workspace', 'mobile-link', 'sdk-build', 'arm64', 'P01', 'P02', 'P14'],
    P02: ['arm64'], P03: ['generation', 'mobile-link'], P07: ['mobile-link', 'arm64', 'P08'],
    P08: ['arm64'], P13: ['arm64', 'P14', 'P15'], W05: ['generation', 'arm64']
  }
  return aggregate(options, 'build', { input, subject: capture,
    dependencies: row => [row.order, ...(supporting[row.order] ?? [])] })
}

export function web(options) {
  const { out } = options
  const results = reviewFrameworks(out, options)
  const input = ref(out, 'W06/references/assets/assets.json')
  const remote = fromProof(options, 'loadingOrder', e => e.type === 'native-presentation')
  const evidence = attach(options, 'checks/web/frameworks.json', results)
  return aggregate(options, 'web', { input, subject: remote, extra: { frameworks: evidence },
    dependencies: row => row.order === 'S08' ? ['remote'] :
      row.order === 'W06' ? ['W06', 'remote'] : [row.order] })
}

export function reviewURL(out, options) {
  const root = join(out, 'S01')
  const report = read(root, 'navigation.json')
  current(report, options)
  current(report.host, options)
  assert.equal(report.trace.length, 8)
  assert.deepEqual(report.host, read(root, 'host/observations.json'))
  for (const [, item] of report.trace) {
    assert.equal(item.grantVisible, false)
    assert.equal(item.sessionVisible, false)
  }
  const rows = read(root, 'host/trace.json'), requests = read(root, 'host/requests.json')
  const origin = new URL(rows.find(row => row.type === 'navigation').url).origin
  const actual = verifyNavigation(rows, requests, origin, options.platform)
  assert.deepEqual(ordered(report.host, Object.keys(actual)), actual)
  return { requests: ref(root, 'host/requests.json'), trace: ref(root, 'host/trace.json'), actual }
}

export function isolation(options) {
  const { out } = options
  const drill = reviewURL(out, options)
  const actor = fromProof(options, 'extensions', event => event.type === 'js-result' &&
    event.data.scenario === 'permission')
  const input = ref(out, 'S01/quickjs.json')
  assert.deepEqual(read(out, input.path), read(out, 'S01/navigation.json').trace)
  const evidence = attach(options, 'checks/isolation/navigation.json', drill)
  return aggregate(options, 'isolation', { input, subject: actor, extra: { navigation: evidence },
    dependencies: row => row.order === 'W10' ? ['W10', 'P08', 'P15'] : [row.order] })
}

export function reviewRN(options) {
  const { out } = options
  const root = join(out, 'W12')
  const { metadata, verified, generated, negativeChecks } = read(root, 'observations.json')
  current(metadata, options)
  assert.equal(metadata.standard, true)
  assert.equal(metadata.bundleSha256, fixtures['render.js'])
  assert.equal(generated.bundleSha256, metadata.bundleSha256)
  assert.equal(generated.sha, metadata.sha)
  assert.equal(generated.diff, 'clean')
  assert.equal(negativeChecks, 16)
  assert.deepEqual(verified, verifyCLI(root, metadata))
  assert.equal(rejectAlteredEvidence(root, metadata), negativeChecks)
  const capture = registered(options, metadata, verified, ref(out, 'W12/observations.json'))
  return { capture, behavior: verified.sequence, artifact: ordered(metadata,
    ['bundleSha256', 'sourceSha256', 'standard', 'origin', 'hermes', 'reactNative']) }
}

export function hostTools(options) {
  const { capture, behavior, artifact } = reviewRN(options)
  const input = ref(options.out, 'P14/native/render.js')
  assert.equal(input.sha256, artifact.bundleSha256)
  return aggregate(options, 'hostTools', { input, subject: capture,
    extra: { cli: attach(options, 'checks/hostTools/cli.json', { artifact, behavior }) },
    dependencies: row => row.order === 'S08' ? ['remote', 'S01', 'W12'] :
      row.order === 'O05' ? ['O04', 'O05', 'W12'] : [row.order] })
}

export function reviewPackage(options) {
  const { out, platform, sha } = options
  const source = read(out, 'O04/observations.json')
  current(source, options)
  for (const [path, hash] of Object.entries(source.files)) assert.equal(ref(out, 'O04/' + path).sha256, hash)
  const { native } = source
  assert.deepEqual(native, read(out, 'O04/native/observations.json'))
  current(native, options)
  const requests = read(out, 'O04/native/requests.json')
  const { bundled, acquired } = native
  assert.match(bundled, /^[a-f0-9]{64}$/)
  assert.match(acquired, /^[a-f0-9]{64}$/)
  const observed = verifySource(read(out, 'O04/native/trace.json'), {
    requests, url: native.urls[1], bundled, acquired, channel: '/v1/apps/reader/channels/stable.dpc',
    package: '/v1/releases/' + acquired + '.dpk'
  }, platform)
  assert.deepEqual(ordered(native, Object.keys(observed)), observed)
  const document = read(out, 'O05/activation.json')
  current(document, options)
  const { deployment, hardware, suites } = document
  const repeated = checkRegistered(join(out, 'O05'), sha, platform, deployment)
  assert.deepEqual(pieces(repeated), ordered(document, Object.keys(repeated)))
  assert.deepEqual(deployment.requests, read(out, 'O05/requests.json'))
  assert.deepEqual(suites, ['activation.log', 'recovery-ffi.log', 'cli.log', 'mobile.log', 'trace.jsonl', 'launches.jsonl'])
  const files = suites.map(name => ref(out, 'O05/' + name))
  return { observed, files, subject: registered(options, hardware, repeated, ref(out, 'O05/activation.json')) }
}

export function ota(options) {
  const { out } = options
  const result = reviewPackage(options)
  const installation = attach(options, 'checks/ota/installation.json', ['O01', 'O02', 'O03', 'O04'].map(id =>
    stepRecord(out, options.summary, id)))
  const recovery = attach(options, 'checks/ota/recovery.json', result.files)
  return aggregate(options, 'ota', { subject: result.subject, input: ref(out, 'O04/native/requests.json'),
    extra: { installation, recovery }, dependencies: row => [row.order] })
}
