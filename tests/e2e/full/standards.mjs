import assert from 'node:assert/strict'
import { join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { artifact, digest, runners, standards } from '../../harness/evidence.mjs'
import { verifyInventory } from '../../conformance/inventory.mjs'
import { verify262 } from '../../conformance/verify262.mjs'
import { checkTransport, verifyWPT } from '../../conformance/wpt/verify.mjs'
import { inputs } from '../../conformance/wpt/server.mjs'
import { pack262 } from '../../conformance/pack.mjs'

export const standardsEntries = { wpt: 'tests/conformance/wpt/run.mjs', test262: 'tests/conformance/run262.mjs' }
export const sourceCache = () => resolve(process.env.DOMPORT_CONFORMANCE_SOURCES ??
  join(homedir(), '.cache', 'domport', 'standards'))

// Produce the application matrix representation only after replaying all raw
// upstream completions. Each WPT file has exactly one pinned window variant.
// Count Test262 completions, never a guessed number of upstream assertions.
export function standardResult(out, suite, identity, sources) {
  assert(Object.hasOwn(standardsEntries, suite))
  const read = name => artifact(out, name)
  const json = name => JSON.parse(read(name))
  const summary = json('result.json')
  const pin = standards[suite]
  const { stage, platform, sha } = identity
  const total = pin.mandatoryVariants
  const expected = {
    sha, platform, stage, suite, commit: pin.commit, tree: pin.tree, mandatoryFiles: pin.mandatory.length,
    status: 'PASS', total, passed: total, failed: 0, skipped: 0, evidence: 'results.jsonl',
    profile: stage === 'integration' ? 'debug' : 'release', physical: false
  }
  for (const [field, value] of Object.entries(expected)) assert.equal(summary[field], value, suite + ' ' + field)
  assert.match(summary.binarySHA256, /^[a-f0-9]{64}$/)
  const device = platform === 'ios' ? runners.ios.simulator :
    runners.android.avdImages.find(image => image.fingerprint === summary.osBuild)
  assert(device, 'Unknown conformance target')
  assert.equal(summary.device, device.model)
  assert.equal(summary.osBuild, device.build ?? device.fingerprint)
  assert.equal(summary.arch, device.abi === 'x86_64' ? 'x86_64' : 'aarch64')
  assert.equal(summary.target, platform === 'ios' ? 'aarch64-apple-ios-sim' : summary.arch + '-linux-android')
  for (const key of ['flaky', 'mock', 'fallback', 'timedOut', 'provisional']) assert(!summary[key])
  const raw = read('results.jsonl')
  assert.equal(digest(raw), summary.digest)
  const payload = read('inputs.json')
  assert.equal(verifyInventory(suite, payload), summary.inputSHA256)
  const input = JSON.parse(payload)
  let details
  if (suite === 'wpt') {
    const manifest = json('manifest.json')
    assert.equal(digest(read('manifest.json')), summary.manifestSHA256)
    if (sources) assert.deepEqual(input, inputs(sources, true).hashes)
    for (const entry of manifest.cases) assert.equal(entry.hash, input[entry.path])
    details = verifyWPT(raw, manifest, summary)
    assert.equal(checkTransport(read('https.jsonl'), manifest), summary.transportSHA256)
    assert.equal(details.failed, 0)
    assert.equal(details.failedSubtests, 0)
    assert.equal(summary.failedSubtests, 0)
    assert.equal(details.assertions, summary.assertions)
  } else {
    if (sources) assert.equal(digest(JSON.stringify(pack262(sources, true))), summary.inputSHA256)
    details = verify262(raw, input, summary)
    assert.equal(details.assertions, total)
  }
  assert.deepEqual(json('variants.json'), JSON.parse(JSON.stringify(details)))
  assert.deepEqual(details.unsupported, [])
  assert.deepEqual(details.exclusions, [])
  const files = suite === 'wpt' ? Object.fromEntries(Object.entries(details.files)
    .map(([path, variant]) => [path, [{ id: path.replace(/\.window\.js$/, '.window.html'), ...variant }]])) :
    JSON.parse(JSON.stringify(details.files))
  const attachments = ['result.json', 'inputs.json', 'results.jsonl', 'variants.json', 'run.log',
    ...(suite === 'wpt' ? ['manifest.json', 'https.jsonl'] : [])]
  return { ...details, files, selected: total, passed: total, inventoryUnit: 'pinned tree paths',
    binarySHA256: summary.binarySHA256,
    source: Object.fromEntries(attachments.map(name => [name, digest(read(name))])) }
}

export async function runStandards(run) {
  const { sha, platform, stage } = run.summary
  const sources = sourceCache()
  for (const [suite, entry] of Object.entries(standardsEntries)) {
    await run.step(suite, platform, async ({ exec }) => {
      const out = join(run.out, suite)
      const args = ['node', entry, '--stage', stage, '--platform', platform, '--sha', sha,
        '--out', out, '--sources', sources]
      if (process.env.DOMPORT_CONFORMANCE_OFFLINE === '1') args.push('--offline')
      await exec(args, { timeout: 90 * 60_000 })
      const detail = standardResult(out, suite, run.summary, sources)
      return { result: suite + '/result.json', variants: detail.selected, assertions: detail.assertions,
        rawSHA256: detail.rawSHA256, source: detail.source }
    })
  }
}
