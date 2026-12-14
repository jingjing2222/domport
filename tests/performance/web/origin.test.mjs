import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { composeStream, intercept } from './capture.mjs'
import { canonical, digest } from './visual.mjs'
import { withPlainSite } from '../../sites/plain/site.mjs'
import { verifyStreamSource } from './verify.mjs'

test('same-origin WebKit worker GET stays in its object store and never enters the HTTPS tape', () => {
  const origin = 'https://127.0.0.1:43971'
  const log = []
  const dispatch = intercept(origin, (_, path, req) => log.push([req.method(), path]))
  const route = (url, method = 'GET') => ({
    request: () => ({ method: () => method, url: () => url }),
    continue: () => log.push('object')
  })
  dispatch(route('blob:' + origin + '/7cd45443-1366-4788-b04c-29ba18c447d0'))
  dispatch(route(origin + '/assets/worker.js?ver=1'))
  for (const url of [
    'blob:https://127.0.0.1:43972/x', 'blob:null/x', 'data:,hello', 'file:///private/',
    'https://127.0.0.1:43972/', 'https://name@127.0.0.1:43971/', origin + '/path#fragment'
  ]) assert.throws(() => dispatch(route(url)))
  assert.throws(() => dispatch(route('blob:' + origin + '/x', 'POST')))
  assert.deepEqual(log, ['object', ['GET','/assets/worker.js?ver=1']])
})

test('performance composition binds the original UTF-8 prefix and the visible Field notes before the gate', () => {
  const link = '<a href="paths/ridge.html">Ridge</a>'
  const meta = '<meta name="viewport" content="width=device-width, initial-scale=1">'
  const prefix = '<!doctype html><body><p id="early">Clear skies • 맑음</p>'
  const tail = '<p id="tail">Outlook updated</p></body>'
  const title = '<h1>Hill walks</h1>'
  const seed = readFileSync(new URL('../../sites/wordpress/seed.json', import.meta.url))
  const journal = JSON.parse(seed)
  const passage = '<h2>Field notes · Hill walks</h2>' + journal.posts.map(({title,date,text,detail}) =>
    `<h3>${title}</h3><p>${date} · ${text} ${detail}</p>`).join('')
  const source = Buffer.from(prefix + tail)
  const composed = composeStream(Buffer.from(meta + '<main>' + title + link + '</main>'), source)
  assert.ok(composed.first.equals(Buffer.from(prefix + meta + passage)))
  assert.equal(composed.source.firstSHA256, digest(Buffer.from(prefix)))
  assert.equal(composed.source.passageSHA256, digest(passage))
  assert.equal(composed.source.seedSHA256, digest(seed))
  assert.equal(composed.source.firstFlightBytes, composed.first.length)
  assert.equal(composed.source.viewportSHA256, digest(meta))
  assert.equal(composed.source.firstFlightSHA256, digest(composed.first))
  assert.equal(composed.source.tailSHA256, digest(Buffer.from(tail)))
  assert.equal(composed.source.linkSHA256, digest(link))
  assert.equal(composed.source.originalSHA256, digest(source))
  assert.equal(composed.source.composedSHA256, digest(composed.body))
  assert.ok(Buffer.from(composed.body.toString().replace(meta + passage, '').replace(link, '')).equals(source))
  for (const malformed of [meta + title + link + link, meta + meta + title + link, link, meta,
    meta + link, link + title + meta, '<body>' + meta + title + link]) {
    assert.throws(() => composeStream(Buffer.from(malformed), source))
  }
  assert.throws(() => composeStream(Buffer.from(meta + title + link), Buffer.from(meta + source)))
  assert.throws(() => composeStream(Buffer.from(meta + title + link), Buffer.from(prefix)))
})

test('the S06 bytes and first visible flight remain identical across all stream actors', async () => {
  await withPlainSite(async site => {
    const index = Buffer.from(await (await fetch(site.url)).arrayBuffer())
    const stream = site.start()
    const response = await fetch(stream.url)
    stream.release()
    const original = Buffer.from(await response.arrayBuffer())
    const { source, body, first } = composeStream(index, original)
    const offset = first.length
    const schedule = [{ offset: 0, size: offset, atMs: 0 },
      { offset, size: body.length - offset, atMs: 0, waitForVisible: true }]
    const entry = { bytes: body.length, chunks: 2, sha256: digest(body),
      scheduleSHA256: digest(canonical(schedule)) }
    verifyStreamSource(source, entry)
    for (const key of Object.keys(source))
      assert.throws(() => verifyStreamSource({ ...source, [key]: null }, entry))
    assert.throws(() => verifyStreamSource(source, { ...entry, sha256: digest(original) }))
    schedule[1].waitForVisible = false
    assert.throws(() => verifyStreamSource(source, { ...entry, scheduleSHA256: digest(canonical(schedule)) }))
  })
})
