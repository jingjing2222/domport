import assert from 'node:assert/strict'
import { randomBytes, createHash } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import { createServer } from 'node:http'
import { createServer as createTLS } from 'node:https'
import { setTimeout as delay } from 'node:timers/promises'
import { createGzip, constants } from 'node:zlib'
import { certificates } from '../sites/wordpress/gateway.mjs'
import { documentFor, resource, scenarios } from './probes.mjs'

const sha = value => createHash('sha256').update(value).digest('hex')
const now = () => process.hrtime.bigint().toString()

class Navigation {
  events = new EventEmitter()
  names = new Set()
  log = { requests: [], responses: [], signals: [], reports: [], errors: [] }

  constructor(scenario, origins, timeout) {
    assert.ok(scenarios.includes(scenario), 'Unknown order scenario')
    this.id = randomBytes(12).toString('hex')
    this.scenario = scenario
    this.origins = origins
    this.timeout = timeout
    const path = '/case/' + this.id + '/'
    this.url = origins.base + path + 'index.html'
    this.documents = { 'index.html': documentFor(this.config()) }
    // Observe the compositor while the child waits on render-blocking CSS.
    // A top-level page may not have a paintable surface at all until then.
    if (scenario.startsWith('reverse')) {
      this.frameURL = origins.base + path + 'stage.html'
      this.documents['stage.html'] = {
        headers: { 'Content-Type':'text/html; charset=utf-8' },
        body: '<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1">' +
          '<style>body{background:#f5f7fb}iframe{border:0;position:fixed;inset:0;width:100%;height:100%}</style>' +
          '<body><iframe id="subject"></iframe><script>requestAnimationFrame(()=>requestAnimationFrame(()=>{' +
          'document.getElementById("subject").src="index.html"}))</script>'
      }
    }
    if (scenario === 'cache') this.documents['warm.html'] = documentFor(this.config(), 'warm.html')
    if (scenario === 'abort') this.documents['replacement.html'] = documentFor(this.config(), 'replacement.html')
  }

  config() {
    return { id: this.id, scenario: this.scenario, ...this.origins }
  }

  mark(name) {
    this.log.signals.push({ name, ns: now() })
    this.names.add(name)
    this.events.emit('change')
  }

  wait(name) {
    const terminal = () => this.names.has(name) || this.closed || this.log.errors.length
    return new Promise((resolve, reject) => {
      const done = error => {
        clearTimeout(timer)
        this.events.removeListener('change', changed)
        if (error) reject(error)
        else resolve()
      }
      const changed = () => {
        if (terminal()) done(!this.names.has(name) && new Error(this.log.errors[0] ?? 'Navigation closed'))
      }
      const timer = setTimeout(() => done(new Error('Timed out waiting for ' + name)), this.timeout)
      this.events.on('change', changed)
      changed()
    })
  }

  failure(error) {
    this.log.errors.push(String(error.message).slice(0, 500))
    this.events.emit('change')
  }

  release(gate) {
    assert.ok(['css', 'tail'].includes(gate))
    assert.ok(!this.names.has('release:' + gate), 'Repeated gate release')
    if (gate === 'tail') assert.ok(this.names.has('request:ack.png'), 'Early image not observed')
    this.mark('release:' + gate)
  }

  async gate(name) {
    if (this.scenario.startsWith('reverse')) {
      if (name === 'first.css') {
        await Promise.all([this.wait('finish:second.css'), this.wait('release:css')])
        return delay(60)
      }
      if (name === 'a.js') {
        await this.wait('finish:b.js')
        if (this.scenario === 'reverse-early') await this.wait('finish:async.js')
        return delay(80)
      }
      if (name === 'async.js' && this.scenario === 'reverse-late') {
        await this.wait('request:parsed')
        return delay(60)
      }
    }
    if (name === 'first.js') {
      await this.wait('finish:last.js')
      return delay(80)
    }
    if (name === 'started') return this.wait('request:abandoned.js')
    if (name === 'abandoned.js') {
      await this.wait('finish:replacement.html')
      return delay(450)
    }
  }

  async handle(req, res, name, origin) {
    const request = { name, origin, ns: now(), method: req.method, credential: !!req.headers.cookie,
      source: req.headers.origin, mode: req.headers['sec-fetch-mode'] }
    this.log.requests.push(request)
    this.mark('request:' + name)
    const number = this.log.requests.length
    let status, started, hash
    const record = event => {
      this.log.responses.push({ number, name, event, status, started, ns: now(), sha256: hash })
      this.mark(event + ':' + name)
    }
    res.once('finish', () => record('finish'))
    res.once('close', () => { if (!res.writableFinished) record('cancel') })
    if (name === 'result') {
      assert.equal(req.method, 'POST')
      let data = ''
      for await (const chunk of req) {
        data += chunk.toString()
        assert.ok(data.length <= 1024 * 256)
      }
      const report = JSON.parse(data)
      assert.equal(report.id, this.id)
      this.log.reports.push(report)
      this.mark('report:' + report.generation)
      status = 204
      started = now()
      res.writeHead(status).end()
      return
    }
    await this.gate(name)
    if (res.destroyed) return
    const file = this.documents[name] ?? resource(name, this.origins.base)
    const { body, tail, headers } = file
    status = file.status ?? 200
    hash = sha(tail ? body + tail : body)
    started = now()
    res.writeHead(status, { 'Cache-Control': 'no-store', ...headers })
    if (!tail) return res.end(body)
    let writer = res
    if (this.scenario === 'stream-gzip') {
      writer = createGzip()
      writer.on('error', error => res.destroy(error))
      writer.pipe(res)
    }
    writer.write(body)
    if (writer !== res) writer.flush(constants.Z_SYNC_FLUSH)
    this.mark('first-chunk')
    await Promise.all([this.wait('request:ack.png'), this.wait('release:tail')])
    assert.ok(!res.destroyed, 'Stream abandoned')
    this.mark('eof')
    writer.end(tail)
  }

  capture() {
    return structuredClone({ id: this.id, url: this.url, scenario: this.scenario, ...this.log })
  }

  close() {
    this.closed = true
    this.events.emit('change')
  }
}

// Gating uses observed requests and actual response completion, independent of
// parser order. Foreign origin and an untrusted TLS endpoint never share ports.
export async function withProbes(use, { timeout = 15_000 } = {}) {
  const active = new Map()
  const cert = certificates()
  const servers = []
  const origins = {}
  const ports = []
  const nav = id => {
    const state = active.get(id)
    assert.ok(state, 'No such navigation')
    return state
  }
  try {
    for (const kind of ['base', 'foreign', 'untrusted']) {
      const handle = (req, res) => {
        const path = new URL(req.url, origins[kind]).pathname
        const match = /^\/case\/([0-9a-f]{24})\/([a-z0-9.-]+)$/.exec(path)
        const state = match && active.get(match[1])
        if (!state) return res.writeHead(404).end()
        state.handle(req, res, match[2], kind).catch(error => {
          if (!state.closed) state.failure(error)
          res.destroy()
        })
      }
      const tls = kind === 'untrusted'
      const server = tls ? createTLS(cert, handle) : createServer(handle)
      servers.push(server)
      server.listen(0, '127.0.0.1')
      await once(server, 'listening')
      const port = server.address().port
      ports.push(port)
      origins[kind] = (tls ? 'https' : 'http') + '://127.0.0.1:' + port
    }
    return await use({
      ...origins, ports, ca: cert.ca,
      start(scenario) {
        const state = new Navigation(scenario, origins, timeout)
        active.set(state.id, state)
        return { id: state.id, url: state.url, frameURL: state.frameURL, scenario }
      },
      document(id, name = 'index.html') { return structuredClone(nav(id).documents[name]) },
      wait(id, signal) { return nav(id).wait(signal) },
      release(id, gate) { nav(id).release(gate) },
      capture(id) { return nav(id).capture() },
      finish(id) {
        const state = nav(id)
        const log = state.capture()
        state.close()
        active.delete(id)
        return log
      }
    })
  } finally {
    for (const state of active.values()) state.close()
    await Promise.all(servers.map(server => new Promise(resolve => {
      server.close(resolve)
      server.closeAllConnections()
    })))
  }
}
