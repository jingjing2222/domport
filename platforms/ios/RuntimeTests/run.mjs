import assert from 'node:assert/strict'
import { copyFileSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { digest } from '../../../tests/harness/evidence.mjs'
import { withSimulator, xc } from './simulator.mjs'
import { inputs, verifyCase } from './verify.mjs'

const appId = 'dev.domport.playground'
const cases = [
  'readEvidenceIsIndependentFromTheSubmittedFrame',
  'failedReplacementRetainsTheRealDocumentAndOldInputDiesOnNewCommit',
  'hostLoadsHTMLAndDoesNotGrantAppPrivileges',
  'disposalDuringInitialMountTerminatesTheOwnerThread',
  'trustedCallsAreAsyncDistinctAndSettleExactlyOnce',
  'revokeCancelsPendingCallsAndSuppressesLateReplies',
  'replacementIsolatesOrdinaryScriptsFromNativeProviders'
]

withSimulator('P09', ({ out, sha, runner, test, sim }) => {
  const { names, device } = test('sdk', cases)
  assert(names.length >= 15)
  const assets = 'examples/web/assets/extensions/'
  const bridge = Object.fromEntries(['app.js', 'domport.requires.json'].map(file => {
    copyFileSync(assets + file, join(out, 'extensions-' + file))
    return [file, digest(readFileSync(assets + file))]
  }))
  let runtime
  const results = inputs.map(input => {
    const { name, filename, source, hash, test: method } = input
    test(name, [method], 'RuntimeUITests/' + method)
    const bundle = sim('get_app_container', appId, 'app')
    const data = sim('get_app_container', appId, 'data')
    const binary = join(bundle, 'DomportPlayground.debug.dylib')
    const built = digest(readFileSync(binary))
    if (runtime) assert.equal(built, runtime, 'The two cases used different runtime binaries')
    runtime = built
    const symbols = xc('nm', '-gj', binary).split('\n').filter(s => s.startsWith('_dp_'))
    for (const symbol of ['create', 'load', 'last_width_read', 'flush', 'release_buffer', 'ack', 'click',
      'close', 'load_extension_script', 'extension_next', 'extension_complete', 'extension_cancel']) {
      assert(symbols.includes('_dp_' + symbol), 'Missing linked runtime symbol ' + symbol)
    }
    writeFileSync(join(out, name + '-symbols.txt'), symbols.join('\n') + '\n')
    const bytes = readFileSync(join(bundle, filename))
    assert(bytes.equals(readFileSync(source)), 'Installed JS differs from fixture')
    assert.equal(digest(bytes), hash)
    writeFileSync(join(out, filename), bytes)
    const trace = join(out, name + '-trace.json')
    copyFileSync(join(data, 'Documents/runtime-trace.json'), trace)
    const events = JSON.parse(readFileSync(trace))
    const summary = verifyCase(events, input, { out, sha, runner, deviceId: device.deviceId })
    sim('uninstall', appId)
    console.log(name, hash, summary.before, '→', summary.after, 'same UIView, idle, replaced and disposed')
    return summary
  })
  return {
    device: device.modelName, osBuild: device.osBuildNumber, abi: device.architecture, runtime,
    cases: results, sdkTests: names, bridge
  }
})
