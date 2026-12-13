import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { readFileSync } from 'node:fs'
import { once } from 'node:events'
import { createHash } from 'node:crypto'
import { chromium, webkit } from 'playwright'

const source = name => readFileSync(new URL(name,import.meta.url))
const html = source('reference.html')
const assets = JSON.parse(source('assets.json'))
const hash = createHash('sha256').update(html).update(source('assets.json')).digest('hex')

function order(events, names) {
  let last = -1
  for (const name of names) {
    assert.equal(events.filter(x => x === name).length,1, 'missing or duplicate '+name+' in '+JSON.stringify(events))
    const i = events.indexOf(name)
    assert(i > last, 'wrong order at '+name+' in '+JSON.stringify(events))
    last = i
  }
}
export function check(events) {
  order(events,['loading','config','classic:123px:false:classic.js','classic-microtask','error:missing',
    'recovered','write-start','written','write-end','dynamic-inline:sync','after-dynamic-inline',
    'interactive','A:interactive','A-microtask','inline-module','module:true','B','resumed','DCL','complete','load'])
  order(events,['insert:first.js:false','insert:last.js:false','insert:natural.js:true','dynamic-A','dynamic-B','load'])
  order(events,['insert:natural.js:true','natural','detached:present:false:true','load'])
  order(events,['module:true','external-load','load'])
  assert(!events.some(name => name.startsWith('forbidden')))
}

// Hold the real HTTP responses until the client requests the later resource.
// There is no sleep or synthetic browser injection in the document.
async function reference(engine) {
  const held = new Map(), finished = []
  const barriers = new Map([['a.js',['last.js','b.js']],['first.js',['last.js']],['held.css',['classic.js']]])
  const server = createServer((req,res) => {
    const name = req.url.slice(1)
    const body = name === 'index.html' ? html : assets[name]
    const mime = name.endsWith('.css') ? 'text/css' : name.endsWith('.html') ? 'text/html' : 'text/javascript'
    const send = () => {
      res.on('finish',() => {
        finished.push(name)
        for (const [other,fn] of held) if (barriers.get(other).every(key=>finished.includes(key))) {
          held.delete(other)
          fn()
        }
      })
      res.writeHead(body ? 200 : 404, {'Content-Type':mime+'; charset=utf-8','Cache-Control':'no-store'})
      res.end(body ?? 'missing')
    }
    if (barriers.has(name) && !barriers.get(name).every(key=>finished.includes(key))) held.set(name,send)
    else send()
  })
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  let browser
  try {
    browser=await engine.launch()
    const page=await browser.newPage()
    await page.goto('http://127.0.0.1:'+server.address().port+'/index.html',{waitUntil:'load',timeout:20_000})
    const events=await page.evaluate(() => window.log)
    check(events)
    order(finished,['classic.js','held.css'])
    order(finished,['b.js','a.js'])
    order(finished,['last.js','first.js'])
    assert.equal(held.size,0)
    return {engine:engine.name(),version:browser.version(),sha256:hash,events,finished}
  } finally {
    await browser?.close()
    server.closeAllConnections()
    server.close()
  }
}

export async function compare(domport) {
  check(domport)
  const references=[]
  for(const engine of [chromium,webkit]) {
    const result=await reference(engine)
    assert.deepEqual([...result.events].sort(),[...domport].sort(),'observation membership differs from '+result.engine)
    references.push(result)
  }
  return {domport,references}
}
