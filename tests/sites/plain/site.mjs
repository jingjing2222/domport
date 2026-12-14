import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { withHttpServer } from '../../harness/services.mjs'

const html = (title, text) => '<!doctype html><html lang="en"><meta charset="utf-8">' +
  '<meta name="viewport" content="width=device-width, initial-scale=1"><title>' + title +
  '</title><body><main><h1>' + title + '</h1>' + text + '</main></body></html>'
const index = html('Hill walks', '<a href="paths/ridge.html">Ridge</a>' +
  '<form action="visit" method="post"><label>Walk <input name="walk"></label><button>Save</button></form>')
const post = html('Ridge', '<a href="#detail">Details</a><p id="detail">Follow the fence.</p><a href="../">All walks</a>')
const receipt = html('Saved', '<a href="./">All walks</a>')
const first = '<!doctype html><meta charset="utf-8"><title>Forecast</title><body>' +
  '<p id="early" style="background:#24714c;color:white;padding:36px">Clear skies • 맑음</p>'
const tail = '<p id="tail">Outlook updated</p></body>'
const mark = (list, event) => list.push({ event, ns: String(process.hrtime.bigint()) })

// No client JavaScript at any URL, including the streamed response. The caller
// supplies a visible-frame observation before releasing the remaining bytes.
export async function withPlainSite(use, {port = 0, streamId} = {}) {
  if (streamId !== undefined) assert.match(streamId,/^[0-9a-f]{24}$/)
  const streams = new Map()
  const requests = []
  return withHttpServer((req, res) => {
    const route = req.url
    requests.push([req.method, route])
    res.setHeader('Content-Type', 'text/html; charset=utf-8')
    res.setHeader('Content-Security-Policy', "script-src 'none'; object-src 'none'")
    res.setHeader('Cache-Control', 'no-store')
    if (route === '/') return res.end(index)
    if (route === '/paths/ridge.html') return res.end(post)
    if (route === '/saved') return res.end(receipt)
    if (route === '/visit' && req.method === 'POST') {
      let data = ''
      req.on('data', bytes => { data += bytes; if (data.length > 1024) req.destroy() })
      req.on('end', () => {
        if (new URLSearchParams(data).get('walk') !== 'Ridge') return res.writeHead(400).end()
        res.writeHead(303, { Location: '/saved' }).end()
      })
      return
    }
    const stream = streams.get(route)
    if (!stream || stream.response) return res.writeHead(404).end()
    stream.response = res
    res.write(first)
    mark(stream.timeline, 'chunk')
    stream.timeout = setTimeout(() => {
      mark(stream.timeline, 'timeout')
      res.destroy()
    }, 15_000)
    res.on('close', () => clearTimeout(stream.timeout))
  }, async url => {
    function start() {
      const path = '/stream/' + (streamId ?? randomBytes(12).toString('hex'))
      assert(!streams.has(path), 'A prior stream is still in flight')
      const state = { timeline: [] }
      streams.set(path, state)
      return {
        url: new URL(path, url).href,
        timeline: state.timeline,
        release() {
          assert.deepEqual(state.timeline.map(t => t.event), ['chunk'])
          assert.ok(!state.response.destroyed)
          mark(state.timeline, 'visible')
          clearTimeout(state.timeout)
          state.response.end(tail)
          mark(state.timeline, 'eof')
          streams.delete(path)
        }
      }
    }
    return use({ url, start, requests })
  },port)
}
