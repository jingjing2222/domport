import assert from 'node:assert/strict'
import { once } from 'node:events'
import { get } from 'node:http'
import { test } from 'node:test'
import { exchange } from '../sites/wordpress/gateway.mjs'
import { scenarios } from './probes.mjs'
import { withProbes } from './server.mjs'
import { verifyPresentations } from './validate.mjs'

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

test('each screenshot belongs to its stage and lies inside the observed signal window', () => {
  const frame = (stage, ns, pixels) => ({
    stage, ns, pixels, path: 'reverse-early-' + stage + '.png', sha256: 'f'.repeat(64)
  })
  const trace = {
    scenario: 'reverse-early',
    signals: [
      { name: 'finish:second.css', ns: '10' }, { name: 'release:css', ns: '30' },
      { name: 'report:1', ns: '40' }
    ],
    presentations: [frame('css-blocked', '20', 0), frame('complete', '50', 2501)]
  }
  verifyPresentations(trace, 1)
  const reject = edit => {
    const copy = structuredClone(trace)
    edit(copy.presentations[0], copy.presentations[1], copy.signals)
    assert.throws(() => verifyPresentations(copy, 1), assert.AssertionError)
  }
  for (const pixels of ['2501', 2500.5, 2500, 2 ** 53]) reject((_, last) => { last.pixels = pixels })
  for (const ns of ['10', '9', '30', '31', ' 20', '020', 20]) reject(first => { first.ns = ns })
  reject(first => { first.pixels++ })
  reject((first, last) => { last.path = first.path })
  reject((_, last) => { last.path = 'reverse-late-complete.png' })
  reject((_, last) => { last.ns = '40' })
  reject((_, last, signals) => { signals[1].name = 'release:tail' })
  reject((_, last, signals) => { signals.push({ name: 'release:tail', ns: '35' }) })
  reject((_, last, signals) => { signals.push(signals[1]) })
})

test('a cached navigation needs a frame after the second report', () => {
  const trace = {
    scenario: 'cache',
    signals: [{ name: 'report:1', ns: '1' }, { name: 'report:2', ns: '3' }],
    presentations: [{ stage: 'complete', ns: '4', pixels: 3000, path: 'cache-complete.png', sha256: 'a'.repeat(64) }]
  }
  verifyPresentations(trace, 2)
  trace.presentations[0].ns = '2'
  assert.throws(() => verifyPresentations(trace, 2), assert.AssertionError)
})
