import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { X509Certificate } from 'node:crypto'
import { channel } from 'node:diagnostics_channel'
import { once } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { Agent, createServer, get } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { finished } from 'node:stream/promises'
import { test } from 'node:test'
import { checkedOutput, publicationDelay, wordpressFailure } from '../../harness/wordpress.mjs'
import { fixtureLock, read } from './assets.mjs'
import { certificates, exchange, safePath, withGateway } from './gateway.mjs'
import { cases, withAndroidOrigin, withSite } from './site.mjs'
import { checkSecrets, compare, fixtureFailure } from './verify.mjs'
import { scriptFailure } from './browser.mjs'
import { moduleEntries } from './module-order.mjs'

test('the Navigation import and its standalone tag identify one scoped graph', () => {
  const origin = 'https://fixture.invalid'
  const entries = { runtime: origin + '/blog/interactivity/index.min.js?ver=aa',
    navigation: origin + '/blog/navigation/view.min.js?ver=bb', counter: origin + '/blog/counter.mjs?ver=cc' }
  const nav = '@wordpress/block-library/navigation/view'
  const runtime = '@wordpress/interactivity'
  const render = ({ dependency = entries.navigation, shared = entries.runtime, reverse = false, duplicate = false } = {}) => {
    const imports = { [nav]: dependency, [runtime]: shared }
    const counter = '<script type="module" src="' + entries.counter + '" id="field-notes/counter-js-module"></script>'
    const tag = '<script type="module" src="' + entries.navigation + '" id="' + nav + '-js-module"></script>'
    return '<script type="importmap">' + JSON.stringify({ imports }) + '</script>' +
      (reverse ? tag + counter : counter + tag) + (duplicate ? tag : '')
  }
  assert.deepEqual(moduleEntries(render(), origin), entries)
  for (const options of [{ dependency: '' }, { dependency: entries.navigation + '2' }, { duplicate: true },
    { shared: entries.navigation }, { reverse: true }, { shared: 'https://other.invalid/index.min.js' }]) {
    assert.throws(() => moduleEntries(render(options), origin), assert.AssertionError)
  }
  assert.match(read('plugin/counter.mjs').toString(), /^import '@wordpress\/block-library\/navigation\/view'$/m)
})

test('a minified module initialization error retains only its allowed path and coordinates', () => {
  const detail = scriptFailure({ name: 'ReferenceError', message: "Cannot access 'SECRET' before initialization",
    stack: 'callback@https://SECRET.invalid/blog/wp-includes/js/dist/script-modules/interactivity/index.min.js?ver=SECRET:1:10688\n' },
  'documents', 'interactive')
  assert.deepEqual(detail, { type: 'ReferenceError', phase: 'documents', category: 'initialization',
    source: 'interactivity/index.min.js', line: 1, column: 10688, lifecycle: 'interactive' })
  assert(!JSON.stringify(detail).includes('SECRET'))
})

test('browser diagnostics preserve failure classes without printing script inputs or URLs', () => {
  const detail = scriptFailure({ name: 'TypeError', message: 'Load failed?password=SECRET',
    stack: 'handler@https://SECRET.invalid/a/footer.js?nonce=SECRET:10:17\n' }, 'sessions', 'complete')
  assert.deepEqual(detail, { type: 'TypeError', phase: 'sessions', category: 'network', source: 'footer.js',
    line: 10, column: 17, lifecycle: 'complete' })
  const other = scriptFailure({ name: 'SECRET', message: 'SECRET', stack: '/SECRET.js:1:3' }, 'entry', 'navigated')
  assert.equal(other.type, 'Error')
  assert.equal(other.source, 'unknown')
  assert(!JSON.stringify(other).includes('SECRET'))
})

test('reviewed site inputs include all six configurations and pinned assets', async () => {
  assert.deepEqual(fixtureLock(), JSON.parse(read('lock.json')))
  assert.deepEqual(cases, ['classic-root','classic-blog','classic-split','block-root','block-blog','block-split'])
  await assert.rejects(withSite('unknown'), /Unknown site/)
  await assert.rejects(withAndroidOrigin('not-an-emulator', [], () => {}), /isolated emulator/)
})

test('WordPress setup failures identify the command without publishing private output', () => {
  const secret = 'PRIVATE_FIXTURE_VALUE'
  let reads = 0
  const result = { status: 7, get stderr() { reads++; return secret }, get stdout() { reads++; return secret } }
  const inspect = (step, command, expected) => {
    assert.throws(() => checkedOutput(step, command), error => {
      assert.deepEqual(wordpressFailure(error), expected)
      assert.deepEqual(fixtureFailure(error).command, expected)
      assert.match(fixtureFailure(error).frame, /^\/harness\/wordpress\.mjs:\d+:\d+$/)
      assert(!JSON.stringify([error.message, fixtureFailure(error)]).includes(secret))
      return true
    })
  }
  for (const step of ['up','install','version','php','db','down'])
    inspect(step, result, { step, exit: 7 })
  assert.equal(reads, 0)
  inspect(secret, { error: { code: secret } }, { step: 'unknown' })
  inspect('port', { error: { code: 'ETIMEDOUT' }, status: null }, { step: 'port', code: 'ETIMEDOUT' })
  assert.equal(checkedOutput('port', { status: 0, stdout: 'ready\n' }), 'ready')
  const fake = { name: secret, step: 'install', command: { step: secret },
    stack: secret + ' /site.mjs:4:1\n    at /fixture/site.mjs:2:3?' + secret }
  assert.deepEqual(fixtureFailure(fake), { error: 'Error', frame: undefined, command: undefined })
  const diagnostic = fixtureFailure({ name: 'TypeError', stack: '    at open (/fixture/site.mjs:46:10)' })
  assert.deepEqual(diagnostic, { error: 'TypeError', frame: '/site.mjs:46:10', command: undefined })
})

test('secrets, raw dynamic parameters and foreign origins do not pass evidence checks', () => {
  const origin = 'https://127.0.0.1:45678'
  assert.equal(safePath('/notes?nonce=private-value&s=Trail', origin), '/notes?nonce&s')
  assert.throws(() => safePath('https://example.invalid/', origin))
  assert.throws(() => checkSecrets({ password: 'private-value' }, ['private-value']))
  assert.throws(() => checkSecrets({ cookie: 'wordpress_logged_in_abc' }, []))
})

test('private HTTPS keeps a five second hint and protects idle sockets in live and replay', { timeout: 30_000 }, async t => {
  const tls = certificates()
  let hits = 0
  const upstream = createServer(tls, (_req, res) => {
    hits++
    res.end('original')
  })
  upstream.listen(0, '127.0.0.1')
  await once(upstream, 'listening')
  t.after(() => upstream.close())
  const url = 'https://127.0.0.1:' + upstream.address().port
  await withGateway({ url, ca: tls.ca }, async ({ origin, ca, pair }) => {
    const agent = new Agent({ ca, keepAlive: true, maxSockets: 1 })
    const port = Number(new URL(origin).port)
    const connections = []
    const starts = channel('http.server.request.start')
    const observe = ({ request, response }) => {
      const { socket } = request
      if (socket.localPort !== port) return
      // The last body byte can reach the client before the server finishes its write.
      const sent = finished(response, { cleanup: true }).then(() => true, () => false)
      connections.push({ socket, sent })
    }
    starts.subscribe(observe)
    try {
      await pair(async mode => {
        const call = get(origin + '/asset.js', { agent })
        const [response] = await once(call, 'response')
        let body = ''
        for await (const chunk of response) body += chunk
        assert.equal(response.statusCode, 200)
        assert.equal(body, 'original')
        assert.equal(response.headers['keep-alive'], 'timeout=5')
        assert.equal(call.reusedSocket, mode === 'replay')
        assert.equal(connections.length, mode === 'live' ? 1 : 2)
        const { socket, sent } = connections.at(-1)
        assert.ok(await sent, 'Gateway response did not finish')
        assert.ok(!socket.destroyed)
        assert.equal(socket.timeout, 40_000)
      })
      assert.ok(connections[0].socket === connections[1].socket)
      assert.equal(hits, 1)
    } finally {
      starts.unsubscribe(observe)
      agent.destroy()
    }
  })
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
      const issuer = new X509Certificate(crypto.ca)
      const gateway = new X509Certificate(ca)
      const leaf = new X509Certificate(crypto.cert)
      assert.equal(leaf.issuer, issuer.subject)
      assert.notEqual(leaf.issuer, gateway.subject, 'Each fixture needs a distinct issuer name')
      assert(leaf.checkIssued(issuer))
      assert(leaf.verify(issuer.publicKey))
      assert(!leaf.verify(gateway.publicKey))
      assert(!leaf.checkIssued(gateway))
      // A caller cannot override strict trust, even for an otherwise valid IP.
      await assert.rejects(exchange(url, ca, { rejectUnauthorized: false }), {
        code: /^(UNABLE_TO_VERIFY_LEAF_SIGNATURE|UNABLE_TO_GET_ISSUER_CERT_LOCALLY|SELF_SIGNED_CERT_IN_CHAIN)$/
      })
      assert.equal(hits, 0)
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

test('preload and module fetch replay use the original conditional representation', async () => {
  const crypto = certificates()
  const tag = '"opaque-module-v1"'
  const modified = 'Sun, 06 Nov 1994 08:49:37 GMT'
  const script = 'export const moduleValue = 42'
  let hits = 0
  const server = createServer(crypto, (req, res) => {
    hits++
    const validator = req.headers['if-none-match']
    const unchanged = validator === undefined ? req.headers['if-modified-since'] === modified : validator === tag
    res.writeHead(unchanged ? 304 : 200, {
      ETag: tag, 'Last-Modified': modified, 'X-Capture': String(hits),
      ...(unchanged ? {} : { 'Content-Type': 'application/javascript' })
    })
    res.end(unchanged ? undefined : script)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const url = 'https://127.0.0.1:' + server.address().port
    await withGateway({ url, ca: crypto.ca }, async ({origin,ca,pair}) => {
      const get = headers => exchange(origin + '/wp-includes/shared/index.min.js?ver=1', ca, {headers})
      const bare = {}, byTag = { 'If-None-Match': tag }, byDate = { 'If-Modified-Since': modified }
      const tape = await pair(async mode => {
        const order = mode === 'live' ? [bare,byTag,byDate] : [byDate,bare,byTag,bare,byDate,byTag]
        for (const options of order) {
          const response = await get(options)
          assert.equal(response.status, options === bare ? 200 : 304)
          assert.equal(response.headers['x-capture'], options === bare ? '1' : options === byTag ? '2' : '3')
          assert.equal(response.body.toString(), options === bare ? script : '')
        }
      })
      assert.equal(hits, 3)
      assert.deepEqual(tape.replay.responses.map(r => r.reused),[false,false,false,true,true,true])
      checkSecrets(tape, [tag,modified])
      for (const bad of [bare, { 'If-None-Match':'"unknown"' }, { ...byDate, ...byTag }]) {
        await assert.rejects(pair(mode => get(mode === 'live' ? byTag : bad)), /Unrecorded replay/)
      }
      assert.equal(hits, 6)
      // A stale ETag overrides a matching date. Two different dates must
      // also retain their own request slots when replay order changes.
      const staleDate = { 'If-Modified-Since': 'Sat, 05 Nov 1994 08:49:37 GMT' }
      const staleTag = { ...byDate, 'If-None-Match': '"previous"' }
      const variants = [byTag,staleTag,byDate,staleDate,{...byTag,...staleDate}]
      const mixed = await pair(async mode => {
        const order = mode === 'live' ? [0,1,2,3,4] : [3,4,1,2,0]
        for (const i of order) {
          const r = await get(variants[i])
          const full = i === 1 || i === 3
          assert.equal(r.status,full ? 200 : 304,'Wrong conditional status for request '+i)
          assert.equal(r.body.toString(),full ? script : '')
          assert.equal(r.headers['x-capture'],String(i+7),'Replayed another validator')
        }
      })
      assert.equal(hits,11)
      checkSecrets(mixed,[tag,modified,'"previous"',staleDate['If-Modified-Since']])
    })
  } finally {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  }
})

test('document and asset replay match the captured session before serving a single byte', async () => {
  const crypto = certificates()
  const member = { Cookie: 'wordpress_logged_in_site=private-cookie; test=ok' }
  const signed = { ...member, Authorization: 'Bearer private-authorization', 'X-WP-Nonce': 'private-code' }
  let hits = 0
  const server = createServer(crypto, (req, res) => {
    hits++
    res.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'private', Vary: 'Cookie' })
    res.end(req.headers.cookie === member.Cookie ? 'Subscriber' : 'Visitor')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const url = 'https://127.0.0.1:' + server.address().port
    await withGateway({ url, ca: crypto.ca }, async ({ origin, ca, pair }) => {
      const get = (path, headers) => exchange(origin + path, ca, { headers })
      const ok = await pair(async () => {
        assert.equal((await get('/', signed)).body.toString(), 'Subscriber')
        return 'complete'
      })
      assert.deepEqual(ok.live, ok.replay)
      checkSecrets(ok, ['private-cookie', 'private-authorization', 'private-code'])
      for (const [path, live, replay] of [
        ['/', member, {}],
        ['/blog/ridge-path/', member, { Cookie: 'wordpress_logged_in_site=someone-else' }],
        ['/?s=Kestrels', {}, member],
        ['/wp-content/theme/notes.js', member, {}],
        ['/blog/', signed, { ...signed, Authorization: 'Bearer someone-else' }],
        ['/ridge-path/', signed, { ...signed, 'X-WP-Nonce': 'someone-else' }],
        ['/', { Cookie: 'id=first; id=second' }, { Cookie: 'id=second; id=first' }]
      ]) {
        const before = hits
        await assert.rejects(pair(mode => get(path, mode === 'live' ? live : replay)), /Unrecorded replay/)
        assert.equal(hits, before + 1)
      }
      await assert.rejects(pair(async mode => {
        await get('/wp-content/theme/notes.js', member)
        if (mode === 'replay') await get('/wp-content/theme/notes.js', member)
      }), /Unrecorded replay/)
    })
  } finally {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  }
})

test('the private origin is valid for clients one second ahead or behind at publication', t => {
  const dir = mkdtempSync(join(tmpdir(), 'domport-published-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const { ca, cert } = certificates()
  const published = Math.floor(Date.now() / 1000)
  const root = new X509Certificate(ca)
  const leaf = new X509Certificate(cert)
  const earliest = Math.max(root.validFromDate.getTime(), leaf.validFromDate.getTime()) / 1000
  const expiry = Math.min(root.validToDate.getTime(), leaf.validToDate.getTime()) / 1000
  const trust = join(dir, 'root.pem')
  const server = join(dir, 'leaf.pem')
  writeFileSync(trust, ca, { mode: 0o600 })
  writeFileSync(server, cert, { mode: 0o600 })
  // Keep the chain check at each supplied instant. LibreSSL lacks -verify_ip,
  // so check the actual leaf SAN with Node's X509 implementation.
  assert.equal(leaf.checkIP('127.0.0.1'), '127.0.0.1')
  assert.equal(leaf.checkIP('127.0.0.2'), undefined)
  function verify(at, error) {
    const result = spawnSync('openssl', ['verify', '-CAfile', trust, '-purpose', 'sslserver',
      '-attime', String(at), server], { encoding: 'utf8', timeout: 5000 })
    assert.ifError(result.error)
    assert.equal(result.signal, null)
    const output = result.stdout + result.stderr
    if (error) {
      assert.equal(result.status, 2, 'Expected a certificate rejection at ' + at)
      assert.match(output, error)
    } else {
      assert.equal(result.status, 0, 'Expected a valid chain at ' + at)
      assert.match(result.stdout, /: OK\s*$/)
    }
  }
  verify(earliest - 1, /error 9 at [01] depth/)
  verify(earliest)
  verify(published - 1)
  verify(published + 1)
  verify(expiry - 1)
  verify(expiry, /error 10 at [01] depth/)
  verify(expiry + 1, /error 10 at [01] depth/)
  assert.throws(() => publicationDelay(root, leaf, (expiry - 1) * 1000), /expiring/)
})

test('both certificate dates bound publication even if only one clock is ahead or expired', () => {
  const now = 1_800_000_000_000
  const cert = (from, to) => ({ validFromDate: new Date(now + from), validToDate: new Date(now + to) })
  const fresh = cert(-2000, 60_000)
  for (const rootFirst of [true, false]) {
    const delay = other => rootFirst ? publicationDelay(fresh, other, now) : publicationDelay(other, fresh, now)
    assert.equal(delay(cert(-1000, 2000)), 0)
    assert.equal(delay(cert(-999, 2000)), 1)
    assert.equal(delay(cert(0, 3000)), 1000)
    assert.equal(delay(cert(1000, 4000)), 2000)
    assert.throws(() => delay(cert(1001, 4000)), /clock/)
    for (const end of [-1, 0, 1000]) assert.throws(() => delay(cert(-2000, end)), /expiring/)
    assert.throws(() => delay(cert(1000, 3000)), /expiring/)
  }
})

test('a replayed form requires the original content type as well as the submitted bytes', async () => {
  const crypto = certificates()
  const form = 'application/x-www-form-urlencoded'
  let hits = 0
  const server = createServer(crypto, (req, res) => {
    hits++
    req.resume()
    res.writeHead(req.headers['content-type'] === form ? 303 : 415).end()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const url = 'https://127.0.0.1:' + server.address().port
    await withGateway({ url, ca: crypto.ca }, async ({ origin, ca, pair }) => {
      const submit = type => exchange(origin + '/wp-admin/admin-post.php', ca, {
        method: 'POST', headers: type === undefined ? {} : { 'Content-Type': type }
      }, 'note=private-form-value')
      const valid = await pair(async () => (await submit(form)).status)
      assert.equal(valid.live.observation, 303)
      assert.deepEqual(valid.live, valid.replay)
      checkSecrets(valid, ['private-form-value'])
      for (const type of [undefined, 'text/plain', 'application/json', 'multipart/form-data; boundary=unused']) {
        const before = hits
        await assert.rejects(pair(async mode => (await submit(mode === 'live' ? form : type)).status),
          /Unrecorded replay/)
        assert.equal(hits, before + 1)
      }
    })
  } finally {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  }
})
