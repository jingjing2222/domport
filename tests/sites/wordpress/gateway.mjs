import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, request } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { isDeepStrictEqual } from 'node:util'
import { prepareOriginClock } from '../../harness/wordpress.mjs'
import { run, sha256 } from './assets.mjs'

// Unique, short-lived CA per test. No key leaves the private directory or process.
export function certificates() {
  const dir = mkdtempSync(join(tmpdir(), 'domport-origin-'))
  const ssl = (...args) => run('openssl', args, undefined, dir)
  const read = name => readFileSync(join(dir, name))
  try {
    const req = ['req', '-newkey', 'rsa:2048', '-nodes']
    // Without a key identifier, a same-name root can be selected as the
    // issuer before signature validation. Keep independent fixtures distinct.
    ssl(...req, '-x509', '-days', '1', '-subj', '/CN=Private Domport origin-' + randomUUID(),
      '-addext', 'basicConstraints=critical,CA:TRUE', '-keyout', 'root.key', '-out', 'root.pem')
    ssl(...req, '-subj', '/CN=localhost', '-keyout', 'site.key', '-out', 'site.csr')
    writeFileSync(join(dir, 'ext'),
      'subjectAltName=DNS:localhost,IP:127.0.0.1\nbasicConstraints=CA:FALSE\nextendedKeyUsage=serverAuth\n')
    ssl('x509', '-req', '-in', 'site.csr', '-CA', 'root.pem', '-CAkey', 'root.key',
      '-CAcreateserial', '-days', '1', '-extfile', 'ext', '-out', 'site.pem')
    const ca = read('root.pem'), cert = read('site.pem')
    prepareOriginClock(ca, cert)
    return { ca, key: read('site.key'), cert,
      minVersion: 'TLSv1.2', maxVersion: 'TLSv1.3' }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

async function collect(stream) {
  const buffers = []
  let size = 0
  for await (const chunk of stream) {
    size += chunk.length
    if (size > 16 * 1024 ** 2) throw new Error('Fixture payload limit exceeded')
    buffers.push(chunk)
  }
  return Buffer.concat(buffers)
}

function headers(source) {
  const fields = { ...source }
  for (const field of ['connection', 'keep-alive', 'proxy-connection', 'te', 'trailer',
    'transfer-encoding', 'upgrade', 'proxy-authenticate', 'proxy-authorization']) delete fields[field]
  return fields
}

export function exchange(url, ca, options = {}, bytes = undefined) {
  return new Promise((resolve, reject) => {
    const call = request(url, { ...options, ca, agent: false, timeout: 20_000, rejectUnauthorized: true },
      response => collect(response).then(body => resolve({ status: response.statusCode,
        headers: headers(response.headers), body }), reject))
    call.on('error', reject)
    call.on('timeout', () => call.destroy(new Error('Private HTTPS origin timed out')))
    call.end(bytes)
  })
}

export function safePath(value, origin) {
  const url = new URL(value, origin)
  assert.equal(url.origin, origin, 'Cross-origin redirect escaped the fixture')
  const query = [...url.searchParams.keys()].map(key => encodeURIComponent(key)).sort()
  return url.pathname + (query.length ? '?' + query.join('&') : '')
}

function record(origin, req, response) {
  const { status, body, headers: h } = response
  return {
    method: req.method, path: safePath(req.url, origin), status,
    type: h['content-type'], bytes: body.length, sha256: sha256(body),
    headersSHA256: sha256(JSON.stringify(h)),
    redirect: h.location && safePath(h.location, origin),
    schedule: response.schedule,
    // Redact query values, Cookie, Set-Cookie, dynamic nonces and request bodies.
    cookiePaths: (h['set-cookie'] ?? []).map(cookie => /;\s*path=([^;]*)/i.exec(cookie)?.[1] ?? 'default')
  }
}

function plan(size) {
  const chunks = []
  for (let offset = 0; offset < size; offset += 16384) {
    chunks.push({ atMs: chunks.length * 2, offset, size: Math.min(size - offset, 16384) })
  }
  return chunks
}

async function deliver(res, response) {
  const { status, headers, schedule, body } = response
  res.writeHead(status, { ...headers, 'content-length': body.length })
  const start = performance.now()
  for (const { atMs, offset, size } of schedule) {
    const remaining = atMs - (performance.now() - start)
    if (remaining >= 1) await delay(remaining)
    if (res.destroyed) return
    res.write(body.subarray(offset, offset + size))
  }
  res.end()
}

// Scope identifiers to this half of one private tape. They encode equality
// inside a session without making cookie values or nonces recoverable offline.
function sessionReader() {
  const cookies = new Map(), rest = new Map(), ajax = new Map()
  const tag = (index, value) => {
    if (!value) return null
    if (!index.has(value)) index.set(value, index.size + 1)
    return index.get(value)
  }
  const loggedIn = /^wordpress_logged_in_[^=]+=(.*)$/
  return (req, path, body, headers) => {
    const sent = (req.headers.cookie ?? '').split(/;\s*/).flatMap(part => {
      const found = loggedIn.exec(part)
      return found ? [tag(cookies, found[1])] : []
    })
    const issued = (headers['set-cookie'] ?? []).flatMap(part => {
      const [pair, ...fields] = part.split(/;\s*/)
      const found = loggedIn.exec(pair)
      if (!found) return []
      const path = fields.find(k => /^path=/i.test(k))?.slice(5)
      const value = found[1]
      return [{ id: !value || value === 'deleted' ? null : tag(cookies, value),
        path: /^\/(?:blog\/|wp\/)?$/.test(path) ? path : 'other',
        secure: fields.some(k => /^secure$/i.test(k)),
        httpOnly: fields.some(k => /^httponly$/i.test(k)) }]
    })
    const result = { sent, issued }
    if (path.includes('/wp-json/')) result.rest = tag(rest, req.headers['x-wp-nonce'])
    if (path.endsWith('/wp-admin/admin-ajax.php')) {
      result.ajax = tag(ajax, new URLSearchParams(body.toString('utf8')).get('confirmation'))
    }
    return result
  }
}

// A conditional GET may finish in a different navigation from the same
// resource's preload. Identify the exact packet and the requesting session
// separately. Keys never leave this particular run. The public labels encode
// equality only, never the credential, query, body, or validator itself.
const credentials = req => [req.headers.cookie, req.headers.authorization, req.headers['x-wp-nonce']]
// The pinned weather iframe is a file in the fixture, not a PHP page.
// Only a session-aware pair can prove that every recorded version is public.
function staticFile(path, sessions) {
  return /^\/(?:wp\/|blog\/)?wp-(content|includes)\/.*\.(?:m?js|css|woff2?|png|svg|jpe?g)$/.test(path) ||
    (sessions && /^\/(?:wp\/|blog\/)?wp-content\/mu-plugins\/field-notes\/forecast\.html$/.test(path))
}

// Incoming names are already lower-case. Date reflects the time of the
// request, and deliver() replaces Content-Length with the actual body size.
// All other end-to-end fields (including unknown ones) stay private here.
function representationHeaders({date, 'content-length': length, ...fields}) {
  return fields
}

// A 304 can omit metadata. Any fields it does supply must agree with the
// corresponding 200, regardless of which one finished first.
function consistentHeaders(file,status,headers) {
  const fields = representationHeaders(headers)
  if (file.has(status)) return isDeepStrictEqual(file.get(status),fields)
  file.set(status,fields)
  const full = file.get(200), cached = file.get(304)
  return !full || !cached || Object.entries(cached).every(([k,v])=>isDeepStrictEqual(full[k],v))
}

function captureReader(origin) {
  const routes = new Map(), variants = new Map(), requests = new Map()
  const sources = new WeakMap(), files = new Map()
  return (scope, req, payload, key, response, conditional, entry) => {
    const label = (set, value) => {
      if (scope.mode === 'live' && !set.has(value)) set.set(value,set.size+1)
      assert(set.has(value), 'Unobserved replay request context')
      return set.get(value)
    }
    const route = label(routes,JSON.stringify([req.method,req.url,sha256(payload)]))
    const request = label(requests,JSON.stringify([route,credentials(req)]))
    if (scope.mode === 'live') {
      sources.set(response,{index:scope.log.length,request})
      if (!files.has(route)) files.set(route,{eligible:true,rows:[],headers:new Map()})
      const file = files.get(route)
      file.rows.push(entry)
      const {headers,status,body} = response
      const varies = (headers.vary ?? '').split(',').map(v=>v.trim().toLowerCase())
      file.eligible &&= req.method === 'GET' && !req.headers.authorization &&
        staticFile(entry.path.split('?')[0],true) &&
        !headers['set-cookie'] && !headers.location &&
        !/\b(private|no-store)\b/i.test(headers['cache-control'] ?? '') &&
        varies.every(v => !v || v === 'accept-encoding') &&
        ((status === 304 && conditional && !body.length) || status === 200)
      if (status === 200) {
        file.body ??= body
        file.eligible &&= file.body.equals(body)
      }
      file.eligible &&= consistentHeaders(file.headers,status,headers)
    }
    const source = sources.get(response)
    assert(source)
    const file = files.get(route)
    const shareable = !!(file.eligible && file.body)
    if (scope.mode === 'replay') {
      // Even an immutable asset can repeat only inside its exact request
      // context. Labels expose equality without retaining header values.
      assert.equal(source.request,request,'Replay crossed request contexts')
      assert(shareable || !entry.reused, 'Private replay cannot repeat a response')
    }
    entry.capture = { source:source.index, route, request, variant:label(variants,key),
      conditional, shareable, originSHA256:sha256(origin) }
    if (scope.mode === 'live') {
      for (const row of file.rows) row.capture.shareable = shareable
    }
  }
}

// One private endpoint stays at the same origin for live and replay. The raw tape,
// including authentication state, exists only inside pair() and is never serialized.
export async function withGateway(upstream, use, port = 0) {
  assert(Number.isInteger(port) && (port===0 || (port>=1024 && port<=65535)))
  const options = certificates()
  let origin
  let active
  const pending = new Set()
  const server = createServer(options, (req, res) => {
    const scope = active
    const task = (async () => {
      if (req.headers.host !== new URL(origin).host || !/^\/(?!\/)/.test(req.url)) {
        return res.writeHead(400).end()
      }
      const payload = await collect(req)
      const target = new URL(req.url, upstream.url)
      assert.equal(target.origin, new URL(upstream.url).origin)
      const dynamic = req.method === 'POST' || /\/(?:wp-json|wp-admin)\/|\/wp-login\.php/.test(target.pathname)
      // Ordinary GET responses can carry a signed-in reader and fresh
      // nonces. The cookie order also matters for duplicate names on
      // different paths. Keep the full context private to this tape.
      const auth = credentials(req)
      // Preload and import can complete in either order. Conditional requests
      // must never consume the body's slot, nor a cold request receive a 304.
      // Keep the original validators in memory only, beside the private tape.
      const validators = [req.headers['if-none-match'], req.headers['if-modified-since']]
      const conditional = validators.some(value => value !== undefined)
      // WordPress decodes identical bytes differently depending on the
      // request media type and parameters. Keep these private to the pair.
      const key = JSON.stringify([req.method, req.url, req.headers['content-type'], sha256(payload), auth, validators])
      let response
      let reused = false
      if (scope?.mode === 'replay') {
        const index = scope.cursors.get(key) ?? 0
        const records = scope.tape.get(key)
        response = records?.[index]
        // A preload can race the module loader. Permit a second read of a
        // previously captured immutable resource, never a dynamic or POST reply.
        if (!response && records && !dynamic && req.method === 'GET' &&
            staticFile(target.pathname,!!scope.session) &&
            !req.headers.authorization &&
            records.every(r => r.status === records[0].status &&
              (r.status === 200 || (conditional && r.status === 304 && !r.body.length)) &&
              !r.headers['set-cookie'] && !r.headers.location &&
              !/\b(private|no-store)\b/i.test(r.headers['cache-control'] ?? '') &&
              (r.headers.vary ?? '').split(',').every(v => !v.trim() || v.trim().toLowerCase() === 'accept-encoding') &&
              isDeepStrictEqual(representationHeaders(r.headers),representationHeaders(records[0].headers)) &&
              r.body.equals(records[0].body))) {
          response = records[0]
          reused = true
        }
        if (!response) {
          const reason = records ? 'exhausted variant' : 'unknown variant'
          throw new Error('Unrecorded replay request ' + safePath(req.url, origin) + ' (' + reason + ')')
        }
        scope.cursors.set(key, index + 1)
      } else {
        // Keep the external Host and TLS scheme for WordPress URL and cookie generation.
        response = await exchange(target, upstream.ca, { method: req.method,
          headers: { ...headers(req.headers), 'accept-encoding': 'identity' } }, payload)
        response.schedule = plan(response.body.length)
        if (scope) {
          if (!scope.tape.has(key)) scope.tape.set(key, [])
          scope.tape.get(key).push(response)
        }
      }
      if (scope) {
        const entry = { ...record(origin, req, response), reused }
        if (scope.session) {
          entry.session = scope.session(req, target.pathname, payload, response.headers)
          scope.capture(scope, req, payload, key, response, conditional, entry)
        }
        scope.log.push(entry)
      }
      await deliver(res, response)
    })().catch(error => {
      if (!res.destroyed && scope) scope.error ??= error
      res.destroy()
    }).finally(() => pending.delete(task))
    pending.add(task)
  })
  // Preserve the five-second HTTP hint. Allow for mobile clients that pool
  // a socket for 30 seconds between asset bursts, in both live and replay.
  server.keepAliveTimeout = 5_000
  server.keepAliveTimeoutBuffer = 35_000
  server.listen({port, host:'127.0.0.1', exclusive:true})
  await once(server, 'listening')
  origin = 'https://127.0.0.1:' + server.address().port
  const ca = options.ca
  async function pair(run, { sessions = false } = {}) {
    assert.ok(!active, 'Fixture recordings cannot overlap')
    const tape = new Map()
    const summaries = {}
    const capture = sessions && captureReader(origin)
    try {
      for (const mode of ['live', 'replay']) {
        const scope = active = { mode, tape, capture, cursors: new Map(), log: [] }
        if (sessions) scope.session = sessionReader()
        try {
          const observation = await run(mode)
          await Promise.all([...pending])
          summaries[mode] = { observation, responses: scope.log }
        } finally {
          await Promise.all([...pending])
          active = undefined
          if (scope.error) throw scope.error
        }
      }
      return summaries
    } finally {
      tape.clear()
    }
  }
  try {
    if (port) assert.equal(server.address().port,port)
    // Prove strict certificate and hostname checks before opening browser contexts.
    await assert.rejects(exchange(origin, upstream.ca), {
      code: /^(UNABLE_TO_VERIFY_LEAF_SIGNATURE|UNABLE_TO_GET_ISSUER_CERT_LOCALLY|SELF_SIGNED_CERT_IN_CHAIN)$/
    })
    return await use({ origin, ca, pair })
  } finally {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
    await Promise.all([...pending])
  }
}
