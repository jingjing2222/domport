import assert from 'node:assert/strict'
import test from 'node:test'
import { composeStream, intercept } from './capture.mjs'
import { digest } from './visual.mjs'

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

test('performance composition binds the original UTF-8 prefix and both authored additions', () => {
  const link = '<a href="paths/ridge.html">Ridge</a>'
  const meta = '<meta name="viewport" content="width=device-width, initial-scale=1">'
  const prefix = '<!doctype html><body><p id="early">Clear skies • 맑음</p>'
  const tail = '<p id="tail">Outlook updated</p></body>'
  const source = Buffer.from(prefix + tail)
  const composed = composeStream(Buffer.from(meta + '<main>' + link + '</main>'), source)
  assert.ok(composed.first.equals(Buffer.from(prefix + meta)))
  assert.equal(composed.source.firstSHA256, digest(Buffer.from(prefix)))
  assert.equal(composed.source.viewportSHA256, digest(meta))
  assert.equal(composed.source.firstFlightSHA256, digest(composed.first))
  assert.equal(composed.source.tailSHA256, digest(Buffer.from(tail)))
  assert.equal(composed.source.linkSHA256, digest(link))
  assert.equal(composed.source.originalSHA256, digest(source))
  assert.equal(composed.source.composedSHA256, digest(composed.body))
  assert.ok(Buffer.from(composed.body.toString().replace(meta, '').replace(link, '')).equals(source))
  for (const malformed of [meta + link + link, meta + meta + link, link, meta, link + meta, '<body>' + meta + link]) {
    assert.throws(() => composeStream(Buffer.from(malformed), source))
  }
  assert.throws(() => composeStream(Buffer.from(meta + link), Buffer.from(meta + source)))
  assert.throws(() => composeStream(Buffer.from(meta + link), Buffer.from(prefix)))
})
