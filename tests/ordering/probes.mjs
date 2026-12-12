import { createHash } from 'node:crypto'

export const scenarios = [
  'fast', 'reverse-early', 'reverse-late', 'stream', 'stream-gzip', 'dynamic',
  'modules', 'errors', 'cache', 'abort', 'data'
]

export const pixel = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=', 'base64')
export const marker = [36, 113, 76]
const early = '<div id="early" style="background:#24714c;color:white;padding:36px">Early body • 맑음</div>'
const html = '<!doctype html><html><head><meta charset="utf-8">' +
  '<meta name="viewport" content="width=device-width, initial-scale=1"><title>Order probe</title>'
const text = (code, extra = '') => '<script nonce="reference"' + extra + '>' + code + '</script>'
const external = (name, flags = '') => '<script src="' + name + '" ' + flags + '></script>'
const end = '</body></html>'

// This script is part of the served document, identical across client engines.
// The same observation array remains available to an in-process engine test.
function install(id, generation, scenario, pending) {
  const events = window.orderProbe = []
  const now = () => globalThis.performance ? performance.now() : Date.now()
  const mark = window.mark = (name, data) => events.push({
    id, generation, name, state: document.readyState, at: now(), data
  })
  const discovery = []
  const styles = []
  if (typeof MutationObserver === 'function') {
    new MutationObserver(records => {
      for (const record of records) for (const item of record.addedNodes) {
        if (!item.getAttribute) continue
        const url = item.getAttribute('src') || item.getAttribute('href')
        if (url) discovery.push({ at: now(), url, tag: item.localName, ready: document.readyState })
      }
    }).observe(document, { childList: true, subtree: true })
  }
  document.addEventListener('load', event => {
    if (event.target.localName === 'link') styles.push({
      at: now(), href: event.target.getAttribute('href'), attached: !!event.target.sheet
    })
  }, true)
  mark('loading')
  document.addEventListener('readystatechange', () => mark(document.readyState))
  document.addEventListener('DOMContentLoaded', () => {
    mark('DOMContentLoaded')
    if (scenario === 'reverse-late') fetch('parsed')
  })
  addEventListener('error', event => {
    if (event.target === window) mark('exception', String(event.message))
    else mark('failed:' + event.target.id)
  }, true)
  document.addEventListener('securitypolicyviolation', event => mark('policy', event.blockedURI))
  const ready = () => events.some(event => event.name === 'load') &&
    pending.every(name => events.some(event => event.name === name))
  const finish = () => {
    if (!ready()) return setTimeout(finish, 10)
    const resources = globalThis.performance?.getEntriesByType?.('resource').map(entry => ({
      url: entry.name, initiator: entry.initiatorType, start: entry.startTime, request: entry.requestStart,
      firstByte: entry.responseStart, end: entry.responseEnd,
      transfer: entry.transferSize, decoded: entry.decodedBodySize
    })) ?? []
    if (typeof fetch === 'function') fetch('result', { method: 'POST',
      body: JSON.stringify({ id, generation, events, resources, discovery, styles }) }).then(() => {
      if (scenario === 'cache' && generation === 1) location.replace('warm.html')
    })
  }
  addEventListener('load', () => {
    mark('load')
    if (scenario !== 'abort' || generation === 2) setTimeout(finish, 30)
  })
}

const classic = `const sample = document.getElementById('box')
mark('classic',{width:getComputedStyle(sample).width,offset:sample.offsetWidth,
  sentinel:!!document.getElementById('sentinel'),src:document.currentScript.getAttribute('src')})
Promise.resolve().then(()=>mark('classic-microtask'))`
const integrity = code => 'sha384-' + createHash('sha384').update(code).digest('base64')
const valid = 'mark("valid-integrity")'

export function documentFor({ id, scenario, foreign, untrusted }, page = 'index.html') {
  const generation = page === 'index.html' ? 1 : 2
  const pending = { modules: ['tla-end', 'imported'], data: ['data-frame'] }[scenario] ?? []
  let body = html + text('(' + install.toString() + ')(' +
    [id, generation, scenario, pending].map(v => JSON.stringify(v)).join(',') + ')')
  const content = '</head><body>' + early
  const headers = { 'Content-Type': 'text/html; charset=utf-8' }
  let tail
  if (scenario === 'stream' || scenario === 'stream-gzip') {
    // A substantial SSR body also crosses the mobile WebKit first-layout
    // threshold while leaving the document and its terminal sentinel open.
    const rows = Array.from({length: 32}, (_, i) => '<li>Trail ' + (i + 1) +
      ' crosses the ridge to the left of the old stone wall before descending towards the coast.</li>')
    body += content + '<ol>' + rows.join('') + '</ol>' + text(`if (document.readyState === 'loading' && document.getElementById('early') &&
      !document.getElementById('tail')) {
      mark('early-access')
      const image=document.createElement('img')
      image.id='early-signal'; image.width=1; image.height=1; image.alt=''
      image.src='ack.png'; document.body.appendChild(image)
    }`)
    tail = '<p id="tail">Remaining bytes</p>' + text('mark("tail")') + end
    if (scenario === 'stream-gzip') headers['Content-Encoding'] = 'gzip'
    return { body, tail, headers }
  }
  if (scenario === 'fast' || scenario.startsWith('reverse')) {
    body += '<link id="first" rel="stylesheet" href="first.css">' +
      '<link id="second" rel="stylesheet" href="second.css">' +
      external('a.js', 'defer') + external('module.js', 'type="module"') + external('b.js', 'defer') +
      external('async.js', 'async') + external('dual.js','async defer') + content + '<div id="box">Measure</div>' +
      text('mark("inline-defer",!!document.getElementById("sentinel"))', ' defer') +
      external('classic.js') + '<p id="sentinel">Later</p>' + text('mark("parsed-tail")')
  } else if (scenario === 'dynamic') {
    body += content + text(`
      mark('write-start')
      document.write('<script>mark("written")<\\/script>')
      mark('write-end')
      const host=document.createElement('div')
      document.body.appendChild(host)
      host.innerHTML='<script>mark("forbidden-inner")<\\/script>'
      for (const src of ['first.js','last.js','natural.js']) {
        const el=document.createElement('script')
        if (src!=='natural.js') el.async=false
        mark('insert:'+src,el.async)
        el.src=src
        document.body.appendChild(el)
      }
      const picture=window.retainedImage=new Image()
      picture.onload=()=>mark('detached')
      picture.src='detached.png'`)
  } else if (scenario === 'modules') {
    body += '<script type="importmap" nonce="reference">' +
      '{"imports":{"entry":"./root.mjs","leaf":"./leaf.mjs"}}</script>' +
      external('graph.mjs','type="module"') + external('tla.mjs','type="module"') +
      external('after.js', 'defer') + external('async.mjs','async type="module"') +
      external('broken.mjs','id="broken" type="module"') + external('forbidden.js', 'nomodule') + content
  } else if (scenario === 'errors') {
    const cross = foreign + '/case/' + id + '/'
    const invalid = untrusted + '/case/' + id + '/forbidden.js'
    headers['Set-Cookie'] = 'scope=fixture; HttpOnly; SameSite=Lax; Path=/case/' + id + '/'
    headers['Content-Security-Policy'] = "script-src 'self' 'nonce-reference' " + foreign + ' ' + untrusted
    body += content + external('missing.js', 'id="missing"') +
      external('mime.js', 'id="mime"') + external(cross + 'denied.js', 'crossorigin id="cors"') +
      external(cross + 'allowed.js', 'crossorigin="use-credentials" id="authorized"') +
      external('integrity.js', 'integrity="' + integrity('mismatch') + '" id="integrity"') +
      external('valid.js', 'integrity="' + integrity(valid) + '"') +
      external(invalid, 'id="certificate"') +
      '<script>mark("forbidden-inline")</script>' +
      external('forbidden.js', 'type="application/json"') +
      text('mark("before-error");throw new Error("order probe")') +
      text('mark("recovered");Promise.resolve().then(()=>mark("recovered-microtask"))')
  } else if (scenario === 'cache') {
    body += content + external('cache.js')
  } else if (scenario === 'abort') {
    body += content + (generation === 1
      ? external('abandoned.js', 'async') + text(`addEventListener('pagehide',()=>navigator.sendBeacon('retired','pagehide'))
      fetch('started').then(() => {
        setTimeout(()=>{mark('forbidden-old-timer');fetch('stale')}, 800)
        location.replace('replacement.html')
      })`)
      : text('mark("replacement")'))
  } else if (scenario === 'data') {
    const frame = '<!doctype html><body><p id="first"></p>' + text(
      'parent.postMessage({status:document.readyState,seen:!!document.getElementById("first"),later:!!document.getElementById("later")},"*")') +
      '<p id="later"></p>'
    body += content + text(`addEventListener("message", e=>{
      if(e.origin==="null" && e.source===frames[0]) mark("data-frame",e.data)
    })`) + '<iframe id="data" src="data:text/html;base64,' + Buffer.from(frame).toString('base64') + '"></iframe>'
  } else throw new Error('Unknown probe')
  return { body: body + end, headers }
}

export function resource(name, origin) {
  const headers = { 'Content-Type': 'text/javascript; charset=utf-8' }
  let status = 200
  const map = {
    'first.css': '#box{width:101px}', 'second.css': '#box{width:123px}',
    'a.js': 'mark("A")', 'b.js': 'mark("B")', 'module.js': 'mark("module",document.currentScript===null)',
    'classic.js': classic, 'async.js': 'mark("async")', 'dual.js':'mark("dual")',
    'first.js': 'mark("dynamic-A")', 'last.js': 'mark("dynamic-B")', 'natural.js': 'mark("natural")',
    'graph.mjs': 'import {result} from "entry"; mark("graph",result()); import("leaf").then(x=>mark("imported",x.answer()))',
    'root.mjs': 'import {answer} from "leaf";mark("root");export function result(){return answer()} export const n=41',
    'leaf.mjs': 'import {n} from "entry";mark("leaf");export function answer(){return n+1}',
    'tla.mjs': 'mark("tla-start"); await new Promise(r=>setTimeout(r,80)); mark("tla-end")',
    'async.mjs': 'mark("async-module")', 'after.js': 'mark("after-module")',
    'broken.mjs': 'import "./module-missing.mjs"; mark("forbidden-broken")',
    'forbidden.js': 'mark("forbidden")', 'allowed.js': 'mark("allowed")',
    'denied.js': 'mark("forbidden-cors")', 'integrity.js': 'mark("forbidden-integrity")',
    'valid.js': valid, 'mime.js': 'mark("forbidden-mime")',
    'cache.js': 'mark("cached")',
    'abandoned.js': 'mark("forbidden-old-script");fetch("stale")',
    'ack.png': pixel, 'detached.png': pixel, parsed: 'ok', started: 'ok', retired: 'ok'
  }
  if (name.endsWith('.css')) headers['Content-Type'] = 'text/css; charset=utf-8'
  if (name.endsWith('.png')) headers['Content-Type'] = 'image/png'
  if (name === 'cache.js') headers['Cache-Control'] = 'public,max-age=3600'
  if (name === 'allowed.js') {
    headers['Access-Control-Allow-Origin'] = origin
    headers['Access-Control-Allow-Credentials'] = 'true'
    headers['Vary'] = 'Origin'
  }
  if (name === 'mime.js') {
    headers['Content-Type'] = 'text/plain'
    headers['X-Content-Type-Options'] = 'nosniff'
  }
  if (!Object.hasOwn(map, name)) status = 404
  return { status, body: status === 404 ? 'missing' : map[name], headers }
}
