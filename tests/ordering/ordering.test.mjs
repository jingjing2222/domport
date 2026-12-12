import assert from 'node:assert/strict'
import { once } from 'node:events'
import { get } from 'node:http'
import { test } from 'node:test'
import { exchange } from '../sites/wordpress/gateway.mjs'
import { scenarios } from './probes.mjs'
import { withProbes } from './server.mjs'

test('each navigation owns fresh routes and signal gates', async () => {
  await withProbes(async server => {
    const first = server.start('stream')
    const next = server.start('stream')
    assert.notEqual(first.id, next.id)
    const request = get(first.url)
    const [response] = await once(request, 'response')
    const [chunk] = await once(response, 'data')
    assert.ok(chunk.includes('id="early"') && !chunk.includes('id="tail"'))
    const ack = await fetch(new URL('ack.png', next.url))
    assert.equal(ack.status, 200)
    assert.throws(() => server.release(first.id, 'tail'), /not observed/)
    assert.equal((await fetch(new URL('ack.png', first.url))).status, 200)
    const ended = once(response, 'end')
    let rest = ''
    response.on('data', bytes => { rest += bytes })
    server.release(first.id, 'tail')
    await ended
    assert.ok(rest.includes('id="tail"'))
    assert.throws(() => server.release(first.id, 'tail'), /Repeated/)
    server.finish(first.id)
    assert.throws(() => server.capture(first.id))
    assert.equal((await fetch(first.url)).status, 404)
  })
})

test('missing image signal fails closed instead of returning the tail', async () => {
  await withProbes(async server => {
    const nav = server.start('stream')
    const response = await fetch(nav.url)
    await assert.rejects(response.text())
    const log = server.finish(nav.id)
    assert.ok(log.errors.some(error => error.includes('Timed out')))
    assert.ok(!log.signals.some(e => e.name === 'eof'))
  }, { timeout: 150 })
})

test('controlled reversal uses an actual second HTTP response, and TLS trust is scoped', async () => {
  await withProbes(async server => {
    const nav = server.start('reverse-late')
    const first = fetch(new URL('a.js', nav.url))
    await server.wait(nav.id, 'request:a.js')
    assert.ok(!server.capture(nav.id).responses.length)
    const second = await fetch(new URL('b.js', nav.url))
    assert.equal(await second.text(), 'mark("B")')
    assert.equal(await (await first).text(), 'mark("A")')
    const target = new URL(new URL(nav.url).pathname, server.untrusted)
    await assert.rejects(exchange(target, undefined), { code: /ISSUER|SIGNATURE|SELF_SIGNED/ })
    assert.equal((await exchange(target, server.ca)).status, 200)
    const log = server.finish(nav.id)
    assert.deepEqual(log.responses.slice(0,2).map(r => r.name), ['b.js','a.js'])
  })
})

test('an unrecognized scenario cannot create an endpoint', async () => {
  assert.equal(scenarios.length, new Set(scenarios).size)
  await withProbes(async server => {
    assert.throws(() => server.start('unknown'), /Unknown/)
  })
})
