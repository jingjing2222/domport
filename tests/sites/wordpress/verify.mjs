import assert from 'node:assert/strict'
import { wordpressFailure } from '../../harness/wordpress.mjs'
import { withReferenceBrowsers } from '../../harness/services.mjs'
import { emittedTags, exercise } from './browser.mjs'
import { withSite } from './site.mjs'
import { moduleBarrier, moduleEntries } from './module-order.mjs'
import { sha256 } from './assets.mjs'

export function fixtureFailure(error) {
  const command = wordpressFailure(error)
  const name = ['AssertionError', 'TypeError', 'RangeError', 'SyntaxError', 'TimeoutError'].includes(error?.name)
    ? error.name : 'Error'
  const frame = /^ +at [^\r\n]*(\/(?:harness\/wordpress|browser|site|gateway|assets|verify|run|reference|frame)\.mjs:[1-9]\d{0,6}:[1-9]\d{0,6})\)?$/m.exec(error?.stack ?? '')?.[1]
  return { error: name, frame, command }
}

export function checkSecrets(value, secrets) {
  const output = JSON.stringify(value)
  for (const secret of secrets) assert.ok(!output.includes(secret), 'Sensitive fixture data in evidence')
  assert.ok(!/wordpress_logged_in_|-----BEGIN .*PRIVATE KEY|(?:rest|ajax)Nonce":"(?!\[redacted\])|reader-[a-f0-9]{16}/.test(output),
    'Unredacted account or session material')
}

const fingerprint = entry => {
  const { reused, ...metadata } = entry
  return sha256(JSON.stringify(metadata))
}
const required = entry => entry.method === 'POST' || entry.redirect ||
  entry.type?.includes('text/html') || entry.type?.includes('application/json')

export function compare(pair) {
  const { live, replay } = pair
  const dynamic = scope => scope.responses.filter(required).map(fingerprint).sort()
  assert.deepEqual(dynamic(live), dynamic(replay), 'Replay changed a required response or redirect')
  const originals = new Set(live.responses.map(fingerprint))
  assert.ok(replay.responses.every(entry => originals.has(fingerprint(entry))))
  for (const scope of [live, replay]) {
    assert.ok(scope.responses.some(e => e.status === 303 && e.method === 'POST'))
    assert.ok(scope.responses.some(e => e.status === 302 && e.path.endsWith('wp-login.php')))
    assert.ok(scope.responses.some(e => e.schedule.length > 1))
    for (const entry of scope.responses) {
      let bytes = 0
      entry.schedule.forEach((chunk, i) => {
        assert.equal(chunk.atMs, i * 2)
        assert.equal(chunk.offset, bytes)
        bytes += chunk.size
      })
      assert.equal(bytes, entry.bytes)
    }
  }
  // Async completion and the count of racing preload requests may vary.
  const stable = scope => {
    const data = structuredClone(scope.observation)
    data.scripts.initial.scripts.sort()
    return data
  }
  assert.deepEqual(stable(live), stable(replay))
}

export async function verifySite(key, progress = () => {}) {
  return withSite(key, async site => {
    const secrets = new Set()
    const html = (await site.fetch()).body
    for (const match of html.matchAll(/"(?:restNonce|ajaxNonce)":"([^"]+)"/g)) secrets.add(match[1])
    const headers = emittedTags(html)
    await assert.rejects(site.fetch('https://example.invalid/'), /scoped/)
    const entries = key.startsWith('block-') ? moduleEntries(html, site.origin) : null
    const ids = []
    const engines = await withReferenceBrowsers(async (browser, name) => {
      const barriers = []
      if (entries) {
        for (const held of ['navigation', 'counter']) {
          progress([key, name, 'hold', held])
          barriers.push(await moduleBarrier(site, browser, entries, held))
        }
      }
      const result = await site.withAccount(async account => {
        assert.ok(!ids.includes(account.id))
        ids.push(account.id)
        secrets.add(account.username)
        secrets.add(account.password)
        assert.equal(site.state().readers, 1)
        const pair = await site.pair(async mode => {
          progress([key, name, mode, 'documents'])
          const documents = await exercise(site, browser, account, mode, false, secrets)
          progress([key, name, mode, 'scripts'])
          const scripts = await exercise(site, browser, account, mode, true, secrets)
          return { documents, scripts }
        })
        compare(pair)
        assert.equal(site.state().receipts, 2, 'Replay reached the live database')
        return { version: browser.version(), barriers, ...pair }
      })
      assert.equal(site.state().readers, 0, 'Account persisted after use')
      assert.equal(site.reset(), site.manifest.contentHash, 'Seeded data changed after reset')
      return result
    })
    assert.equal(ids.length, 2)
    const result = { manifest: site.manifest, headers, engines,
      accountRecreated: true, receiptsReset: true, sessionIsolation: true }
    checkSecrets(result, secrets)
    return result
  })
}
