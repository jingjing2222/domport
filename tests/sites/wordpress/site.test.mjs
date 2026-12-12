import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:https'
import { test } from 'node:test'
import { fixtureLock, read } from './assets.mjs'
import { certificates, exchange, safePath, withGateway } from './gateway.mjs'
import { cases, withAndroidOrigin, withSite } from './site.mjs'
import { checkSecrets, compare } from './verify.mjs'

test('reviewed site inputs include all six configurations and pinned assets', async () => {
  assert.deepEqual(fixtureLock(), JSON.parse(read('lock.json')))
  assert.deepEqual(cases, ['classic-root','classic-blog','classic-split','block-root','block-blog','block-split'])
  await assert.rejects(withSite('unknown'), /Unknown site/)
  await assert.rejects(withAndroidOrigin('not-an-emulator', [], () => {}), /isolated emulator/)
})

test('secrets, raw dynamic parameters and foreign origins do not pass evidence checks', () => {
  const origin = 'https://127.0.0.1:45678'
  assert.equal(safePath('/notes?nonce=private-value&s=Trail', origin), '/notes?nonce&s')
  assert.throws(() => safePath('https://example.invalid/', origin))
  assert.throws(() => checkSecrets({ password: 'private-value' }, ['private-value']))
  assert.throws(() => checkSecrets({ cookie: 'wordpress_logged_in_abc' }, []))
})

test('strict per-origin TLS, immutable replay, request matching and in-memory teardown', async () => {
  const crypto = certificates()
  let hits = 0
  const server = createServer(crypto, (req, res) => {
    hits++
    res.writeHead(200, { 'Content-Type': 'text/plain', 'Set-Cookie': ['id=secret-123; Secure; Path=/'] })
    res.end('A'.repeat(32769))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const url = 'https://127.0.0.1:' + server.address().port
  try {
    await withGateway({ url, ca: crypto.ca }, async ({ origin, ca, pair }) => {
      const perform = payload => exchange(origin + '/wp-login.php', ca, {
        method: 'POST', headers: { Cookie: 'id=secret-123' }
      }, payload)
      const records = await pair(async () => {
        const response = await perform('a')
        assert.equal(response.body.length, 32769)
        assert.equal(response.headers['set-cookie'][0], 'id=secret-123; Secure; Path=/')
        return 'complete'
      })
      assert.equal(hits, 1)
      assert.deepEqual(records.live, records.replay)
      assert.deepEqual(records.live.responses[0].schedule.map(c => c.size), [16384, 16384, 1])
      checkSecrets(records, ['secret-123'])
      await assert.rejects(pair(mode => perform(mode === 'live' ? 'a' : 'different')), /Unrecorded replay/)
      assert.equal(hits, 2)
    })
  } finally {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  }
})

test('replay comparison rejects changed payloads, cookie headers, redirect order fields or schedules', () => {
  const responses = [
    { method: 'POST', path: '/wp-login.php', status: 302, bytes: 0, schedule: [], redirect: '/' },
    { method: 'POST', path: '/wp-admin/admin-post.php', status: 303, redirect: '/?sent',
      headersSHA256: 'A', sha256: 'B', bytes: 16385,
      schedule: [{ offset: 0, size: 16384, atMs: 0 }, { offset: 16384, size: 1, atMs: 2 }] }
  ]
  const live = { responses, observation: { scripts: { initial: { scripts: ['async','header'] } } } }
  const replay = structuredClone(live)
  replay.observation.scripts.initial.scripts.reverse()
  compare({ live, replay })
  for (const change of [{ sha256: 'C' }, { headersSHA256: 'B' }, { redirect: '/' }, { schedule: [] }]) {
    const altered = structuredClone(replay)
    Object.assign(altered.responses[1], change)
    assert.throws(() => compare({ live, replay: altered }))
  }
})

test('session observation keeps equality and cookie attributes without exporting secret material', async () => {
  const crypto = certificates()
  const secrets = ['login-secret', 'nonce-one', 'nonce-two', 'ajax-secret', 'test-user', 'test-password']
  const server = createServer(crypto, (req, res) => {
    res.writeHead(200, { 'Set-Cookie': [
      'wordpress_logged_in_site=login-secret; Path=/blog/; HttpOnly; Secure',
      'other=test-password; Path=/'
    ] })
    res.end('ok')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const url = 'https://127.0.0.1:' + server.address().port
  try {
    await withGateway({ url, ca: crypto.ca }, async ({ origin, ca, pair }) => {
      const run = async () => {
        for (const nonce of ['nonce-one','nonce-one','nonce-two']) {
          await exchange(origin + '/blog/wp-json/notes', ca, { headers: {
            Cookie:'wordpress_logged_in_site=login-secret', 'X-WP-Nonce':nonce
          } })
        }
        await exchange(origin + '/blog/wp-admin/admin-ajax.php', ca, { method:'POST' },
          'confirmation=ajax-secret&user=test-user&pass=test-password')
      }
      const result = await pair(run, { sessions:true })
      checkSecrets(result, secrets)
      assert.deepEqual(result.live, result.replay)
      const rows = result.live.responses.map(r => r.session)
      assert.deepEqual(rows.map(r => r.rest), [1,1,2,undefined])
      assert.deepEqual(rows[0].issued, [{ id:1,path:'/blog/',secure:true,httpOnly:true }])
      assert.deepEqual(rows[0].sent,[1])
      assert.deepEqual(rows[3].sent,[])
      assert.equal(rows[3].ajax,1)
      const plain = await pair(run)
      assert.ok(plain.live.responses.every(r => !Object.hasOwn(r,'session')))
      checkSecrets(plain,secrets)
    })
  } finally {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  }
})
