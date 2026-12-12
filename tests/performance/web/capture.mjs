import assert from 'node:assert/strict'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { request } from 'node:http'
import { createServer } from 'node:https'
import { join } from 'node:path'
import { build, server } from '../../../examples/frameworks/build.mjs'
import { withHttpServer } from '../../harness/services.mjs'
import { withPlainSite } from '../../sites/plain/site.mjs'
import { exchange } from '../../sites/wordpress/gateway.mjs'
import { withSite } from '../../sites/wordpress/site.mjs'
import { digest, canonical, inspect } from './visual.mjs'

function fetchPrivate(url, method = 'GET', data, onFirst) {
  return new Promise((resolve, reject) => {
    const req = request(url, { method, agent: false, timeout: 15_000 }, res => {
      const chunks = []
      res.on('data', bytes => {
        chunks.push(bytes)
        if (chunks.length === 1) {
          try { onFirst?.() } catch (error) { req.destroy(error) }
        }
      })
      res.on('error', reject)
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks), headers: res.headers }))
    })
    req.on('timeout', () => req.destroy(new Error('Fixture application timed out')))
    req.on('error', reject)
    req.end(data)
  })
}

function collect(source, route, method, response, schedule, post) {
  const { body, status } = response
  assert.equal(status, 200)
  assert.ok(body.length && body.length <= 16 * 1024 * 1024)
  assert.ok(!response.headers['set-cookie'] && !response.headers['www-authenticate'])
  const headers = Object.fromEntries(Object.entries(response.headers).filter(([name]) =>
    !['connection','keep-alive','content-length','transfer-encoding'].includes(name)).map(([name,value]) =>
    [name, Array.isArray(value) ? value.join(', ') : value]).sort(([a], [b]) => a.localeCompare(b)))
  const parts = schedule ?? [{ atMs: 0, offset: 0, size: body.length }]
  const result = { route, method, ...(post !== undefined ? { post } : {}), status, headers, schedule: parts,
    routeSHA256: digest(method + ' ' + route), headersSHA256: digest(canonical(headers)),
    scheduleSHA256: digest(canonical(parts)), bytes: body.length, sha256: digest(body), body }
  source.push(result)
  return result
}

export function intercept(origin, record) {
  return route => {
    const req = route.request()
    const parsed = new URL(req.url())
    assert.ok(parsed.origin === origin && !parsed.username && !parsed.password && !parsed.hash)
    // WebKit reports a same-origin blob worker as a GET/XHR. It belongs
    // to this document's object store and has no HTTP representation.
    if (parsed.protocol === 'blob:') {
      assert.equal(req.method(), 'GET')
      return route.continue()
    }
    assert.equal(parsed.protocol, 'https:')
    return record(route, parsed.pathname + parsed.search, req)
  }
}

async function inspectStatic(browser, viewport, data) {
  data.view = await inspect(browser, viewport, data.scene, data.origin + data.entry,
    intercept(data.origin, async (route, path, req) => {
      const target = data.routes.find(r => r.route === path && r.method === req.method())
      assert.ok(target && (target.post === undefined || req.postData() === target.post))
      const { status, headers, body } = target
      await route.fulfill({ status, headers, body })
    }))
  return data
}

export async function frameworks({ browser, viewport, work }) {
  const fixtures = await build(join(work, 'frameworks'))
  const observed = []
  return withHttpServer(server(fixtures, request => observed.push(request)), async root => {
    const result = []
    for (const [scene, name] of [['react-tooltip','react-client'], ['vue-hydration','vue-hydrate']]) {
      const entry = '/' + name + '/'
      const fixture = fixtures[name]
      const data = { scene, entry, origin: root.replace(/^http:/, 'https:').slice(0, -1),
        source: { fixture: name, sha256: fixture.digest, hashes: fixture.hashes }, routes: [] }
      for (const [path, pin] of Object.entries(fixture.hashes)) {
        const route = entry + (path === 'index.html' ? '' : path)
        const response = await fetchPrivate(new URL(route, root))
        assert.equal(collect(data.routes, route, 'GET', response).sha256, pin)
      }
      const api = entry + 'action'
      const action = await fetchPrivate(new URL(api, root), 'POST', '1')
      assert.equal(action.body.toString(), '1')
      assert.deepEqual(observed.at(-1), { name, method: 'POST', path: 'action', body: '1' })
      collect(data.routes, api, 'POST', action, undefined, '1')
      result.push(await inspectStatic(browser, viewport, data))
    }
    return result
  })
}

// On a held response WKWebView can lay out a short weather marker without
// presenting a single pixel. Complete the first flight with both public
// walking-journal entries. Every peer gets the same bytes and the same gate.
export function composeStream(index, complete) {
  const source = complete.toString()
  const text = index.toString()
  const link = text.match(/<a href="paths\/ridge\.html">Ridge<\/a>/g)
  const meta = text.match(/<meta name="viewport" content="width=device-width, initial-scale=1">/g)
  const title = text.match(/<h1>Hill walks<\/h1>/g)
  assert.equal(link?.length, 1)
  assert.equal(title?.length, 1)
  assert.equal(meta?.length, 1)
  assert.ok(text.indexOf(meta[0]) < text.indexOf(title[0]) && text.indexOf(title[0]) < text.indexOf(link[0]))
  assert.ok(!text.slice(0, text.indexOf(meta[0])).includes('<body'))
  const seed = readFileSync(new URL('../../sites/wordpress/seed.json', import.meta.url))
  const journal = JSON.parse(seed)
  assert.deepEqual(journal.posts.map(post => post.slug), ['ridge-path', 'coast-path'])
  const plain = value => {
    assert.equal(typeof value, 'string')
    assert.ok(value.trim() && !/[<>&]/.test(value))
    return value
  }
  const heading = plain(journal.title) + ' · ' + title[0].slice(4, -5)
  const passage = '<h2>' + heading + '</h2>' + journal.posts.map(post =>
    '<h3>' + plain(post.title) + '</h3><p>' + plain(post.date) + ' · ' +
    plain(post.text) + ' ' + plain(post.detail) + '</p>').join('')
  const split = source.indexOf('<p id="tail">')
  assert.ok(split > 0 && source.endsWith('</body>'))
  assert.equal(source.includes('name="viewport"'), false)
  const prefix = Buffer.from(source.slice(0, split))
  const tail = complete.subarray(prefix.length)
  const first = Buffer.concat([prefix, Buffer.from(meta[0] + passage)])
  const body = Buffer.concat([first, tail.subarray(0, -7), Buffer.from(link[0] + '</body>')])
  assert.ok(prefix.equals(body.subarray(0, prefix.length)))
  return { body, first, source: { fixture: 'S06 streaming + viewport, Field notes and Ridge link',
    originalSHA256: digest(complete), firstSHA256: digest(prefix), tailSHA256: digest(tail),
    viewportSHA256: digest(meta[0]), seedSHA256: digest(seed), passageSHA256: digest(passage),
    firstFlightBytes: first.length, firstFlightSHA256: digest(first),
    linkSHA256: digest(link[0]), composedSHA256: digest(body) } }
}

async function inspectHeld({ browser, viewport, tls }, data) {
  let release
  const gate = new Promise(resolve => { release = resolve })
  const server = createServer(tls, async (req, res) => {
    const record = data.routes.find(r => r.method === req.method && r.route === req.url)
    if (!record || req.headers.host !== new URL(data.origin).host) return res.writeHead(404).end()
    res.writeHead(record.status, { ...record.headers, 'content-length': record.bytes })
    for (const part of record.schedule) {
      if (part.waitForVisible) await gate
      res.write(record.body.subarray(part.offset, part.offset + part.size))
    }
    res.end()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    data.origin = 'https://127.0.0.1:' + server.address().port
    const url = data.origin + data.entry
    await assert.rejects(exchange(url, undefined), { code: /CERT|UNABLE_TO_VERIFY/ })
    // The sole certificate exception is a headless reference page routed to
    // this exact origin. The device and every WordPress capture verify the CA.
    data.view = await inspect(browser, viewport, data.scene, url,
      intercept(data.origin, (route, path, req) => {
        assert.ok(req.method() === 'GET' && data.routes.some(r => r.route === path))
        return route.continue()
      }), release)
    return data
  } finally {
    release()
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  }
}

export async function documents(settings) {
  return withPlainSite(async site => {
    const index = await fetchPrivate(site.url)
    const route = '/paths/ridge.html'
    const post = await fetchPrivate(new URL(route, site.url))
    const plain = { scene: 'plain-mpa', origin: site.url.replace(/^http:/, 'https:').slice(0, -1),
      entry: '/', source: { fixture: 'S06 Hill walks' }, routes: [] }
    collect(plain.routes, '/', 'GET', index)
    collect(plain.routes, route, 'GET', post)
    const stream = site.start()
    const response = await fetchPrivate(stream.url, 'GET', undefined, () => stream.release())
    assert.deepEqual(stream.timeline.map(e => e.event), ['chunk','visible','eof'])
    const { body, first, source } = composeStream(index.body, response.body)
    const held = { scene: 'streaming', entry: '/stream', source, routes: [] }
    collect(held.routes, held.entry, 'GET', { ...response, body }, [
      { offset: 0, size: first.length, atMs: 0 },
      { offset: first.length, size: body.length - first.length, atMs: 0, waitForVisible: true },
    ])
    collect(held.routes, route, 'GET', post)
    return [await inspectStatic(settings.browser, settings.viewport, plain), await inspectHeld(settings, held)]
  })
}

export async function wordpress({ browser, viewport }, key) {
  return withSite(key, async site => {
    const entry = new URL(site.url).pathname
    const data = { scene: 'wordpress', site: key, entry, origin: site.origin, source: site.manifest, routes: [] }
    const cache = new Map()
    // Fetch only the anonymous page and the static dependencies its browser
    // actually requests. No login, form, credentials, REST or AJAX playback.
    const halves = await site.pair(async mode => {
      if (mode === 'live') {
        data.view = await inspect(browser, viewport, data.scene, site.url,
          intercept(site.origin, async (route, path, req) => {
            assert.equal(req.method(), 'GET')
            assert.ok(!/\/(?:wp-admin|wp-json)\/|wp-login\.php/.test(path))
            if (!cache.has(path)) cache.set(path, exchange(site.origin + path, site.ca))
            const { status, headers, body } = await cache.get(path)
            assert.ok(status === 200 && !headers['set-cookie'])
            await route.fulfill({ status, headers, body })
          }))
      } else {
        for (const [path, original] of cache) {
          const response = await exchange(site.origin + path, site.ca)
          const live = await original
          assert.ok(live.body.equals(response.body))
          assert.deepEqual(response.headers, live.headers)
          assert.equal(response.status, live.status)
        }
      }
      return cache.size
    })
    assert.equal(halves.live.responses.length, cache.size)
    assert.equal(halves.replay.responses.length, cache.size)
    // Use the replay order, which is sequential and independent of parallel
    // completion on the live origin. Preserve S06's real 16 KiB / 2 ms schedule.
    let index = 0
    for (const [path, item] of cache) {
      const row = halves.replay.responses[index++]
      const record = collect(data.routes, path, 'GET', await item, row.schedule)
      assert.equal(row.sha256, record.sha256)
      assert.ok(halves.live.responses.some(r => r.sha256 === row.sha256 && r.path === row.path &&
        r.headersSHA256 === row.headersSHA256 && JSON.stringify(r.schedule) === JSON.stringify(row.schedule)))
    }
    data.source = { ...data.source, verifiedReplay: index }
    return data
  })
}
