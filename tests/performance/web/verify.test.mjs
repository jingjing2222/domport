import assert from 'node:assert/strict'
import test from 'node:test'
import { canonical, digest } from './visual.mjs'
import { verifyWebTrial } from './verify.mjs'

// Unit fixtures exercise the receipt verifier alone. The actual server and both
// TLS peers are exercised separately by the web-scene transport probe.
for (const host of ['webview', 'domport']) {
  test(host + ' cannot present a primed or measured document before its first body bytes', () => {
    const trial = { index: 3, scene: 'wordpress', site: 'classic-root', network: 'loopback',
      cache: 'warm-primed', host }
    const entry = { method: 'GET', status: 200, routeSHA256: digest('GET /'),
      bytes: 1, sha256: digest('x'), headersSHA256: digest('headers'),
      scheduleSHA256: digest('schedule'), chunks: 1, lastAtMs: 0 }
    const resources = [entry]
    const key = trial.scene + '/' + trial.site
    const scene = { key, scene: trial.scene, network: trial.network, resources,
      payloadSHA256: digest(canonical(resources)), originSHA256: digest('origin') }
    const phase = begin => ({ beginNs: String(begin), firstChunkNs: String(begin + 3),
      bodyVisibleNs: String(begin + 5), entryFlushedNs: String(begin + 4), postCount: 0, tailReleaseNs: null })
    const receipt = { index: trial.index, key, complete: true, error: null, apiDelayMs: 0, waitsForAPI: false,
      originSHA256: scene.originSHA256, payloadSHA256: scene.payloadSHA256, caSHA256: digest('root'),
      leafSHA256: digest('leaf'), prime: phase(0), measured: phase(10), finishNs: '20',
      requests: [0, 10].map((begin, order) => ({ ...entry, order, prime: order === 0,
        requestNs: String(begin + 1), firstFlushNs: String(begin + 3), flushNs: String(begin + 4) })) }
    verifyWebTrial(scene, trial, receipt)
    for (const phase of ['prime', 'measured']) {
      const early = structuredClone(receipt)
      early[phase].bodyVisibleNs = String(BigInt(early[phase].firstChunkNs) - 1n)
      assert.throws(() => verifyWebTrial(scene, trial, early), /before first body bytes/)
    }
  })
}

