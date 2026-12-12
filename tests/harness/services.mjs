import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createReadStream, readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { withWordPress } from './wordpress.mjs'

export { withWordPress }
const pins = JSON.parse(readFileSync(new URL('../../contracts/matrix/browsers.json', import.meta.url)))

export async function withHttpServer(handler, use, port = 0) {
  assert(Number.isInteger(port) && (port===0 || (port>=1024 && port<=65535)))
  const server = createServer(handler)
  server.listen({port, host:'127.0.0.1', exclusive:true})
  await once(server, 'listening')
  try {
    if (port) assert.equal(server.address().port, port)
    return await use('http://127.0.0.1:' + server.address().port + '/')
  } finally {
    const closed = once(server, 'close')
    server.close()
    server.closeAllConnections()
    await closed
  }
}

async function checkBinary(path, expected) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  assert.equal(hash.digest('hex'), expected, 'Browser hash mismatch: ' + path)
}

export async function withReferenceBrowsers(run) {
  const playwright = await import('playwright')
  const root = process.env.PLAYWRIGHT_BROWSERS_PATH ?? join(homedir(), 'Library/Caches/ms-playwright')
  assert.equal(process.platform, 'darwin', 'Pinned reference builds require macOS')
  assert.equal(process.arch, 'arm64', 'Pinned reference builds require arm64')
  const results = {}
  for (const [name, pin] of Object.entries(pins.engines)) {
    for (const [path, expected] of Object.entries(pin.sha256)) await checkBinary(join(root, path), expected)
    const browser = await playwright[name].launch({ headless: true, timeout: 30_000 })
    try {
      assert.equal(browser.version(), pin.version, name + ' version mismatch')
      results[name] = await run(browser, name)
    } finally {
      await browser.close()
    }
  }
  return results
}

// Exercise real networking and a response held open until the parser runs.
// This is the service smoke check. S07 supplies the differential order suite.
export async function checkReferences() {
  let pending
  const events = []
  const mark = type => events.push({ type, ns: process.hrtime.bigint().toString() })
  return withHttpServer((req, res) => {
    res.setHeader('Cache-Control', 'no-store')
    if (req.url === '/') {
      mark('first-chunk')
      pending = res
      res.setHeader('Content-Type', 'text/html; charset=utf-8')
      res.write('<!doctype html><body><p id="first">첫 화면</p><script>' +
        'if (document.readyState==="loading" && document.getElementById("first") && ' +
        '!document.getElementById("tail")) fetch("/ack")</script>')
      res.setTimeout(8000, () => res.destroy())
    } else if (req.url === '/ack' && pending) {
      mark('ack')
      res.end('ok')
      pending.end('<p id="tail">stream-complete</p>')
      pending = undefined
      mark('tail')
    } else {
      res.writeHead(404).end()
    }
  }, async url => {
    const engines = await withReferenceBrowsers(async (browser, name) => {
      const page = await browser.newPage()
      const head = events.length
      await page.goto(url, { timeout: 12_000 })
      assert.equal(await page.locator('#first').textContent(), '첫 화면')
      assert.equal(await page.locator('#tail').textContent(), 'stream-complete')
      const observed = events.slice(head)
      assert.deepEqual(observed.map(e => e.type), ['first-chunk', 'ack', 'tail'])
      return { engine: name, version: browser.version(), events: observed }
    })
    return { check: 'loadingOrder', role: 'reference-smoke', engines }
  })
}

export async function checkWordPress() {
  return withWordPress(async site => {
    const home = await site.fetch('/')
    assert.equal(home.status, 200)
    assert.match(home.body, /Domport test site/)
    const rest = await site.fetch('/?rest_route=/')
    assert.equal(rest.status, 200)
    assert.equal(JSON.parse(rest.body).name, 'Domport test site')
    assert.throws(() => site.fetch('https://example.invalid/'), /scoped/)
    return { check: 'wordpress', role: 'service-smoke', wordpress: site.version, php: site.php,
      database: site.database, homeStatus: home.status, restStatus: rest.status, tlsVerified: true }
  })
}
