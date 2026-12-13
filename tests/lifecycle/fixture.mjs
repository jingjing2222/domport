// Only real document requests advance these gates. The first two require a
// trusted native button click. An open HTML response and an async script hang
// independently until those clicks, even under slow simulator startup.
import { appendFileSync, readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { identity } from '../ota/pack/fixture.mjs'

const font = readFileSync(new URL('./fonts/square.woff2', import.meta.url))
const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAABgAAAAMCAIAAAD3UuoiAAAAGElEQVR4nGP4f4aBKog6powaNGrQsDUIANJYBH/lHAvfAAAAAElFTkSuQmCC', 'base64')
const initial = `<!doctype html><meta charset="utf-8">
<style>
@font-face{font-family:Square;src:url(/square.woff2) format('woff2')}
button{display:block;width:208px;height:64px;background-color:#24714c}
#pane{width:256px;height:88px;overflow:auto}
#sheet{height:200px}
#extent{height:1600px}
#sample{display:block;font-family:Square,serif;font-size:19px;line-height:28px}
img{display:block}
</style>
<script async src="/delayed.js"></script>
<body><div id="pane"><div id="sheet"><button id="advance">Waiting</button></div></div>
<div id="sample">IIII</div>
<img id="hero" src="/hero.png" width="24" height="12"><div id="extent"></div>
<script>
const button=document.getElementById("advance")
const log=[document.readyState]
let phase=0
let hides=0
const mark=(step,title)=>{phase=step;button.textContent=title}
addEventListener("pagehide",event=>{if(event.persisted)hides++})
addEventListener("pageshow",event=>{
    if(!event.persisted)return
    const once=log.join(",")==="loading,interactive,async,complete"
    if(phase===3&&hides===1&&once)mark(4,"Restored")
    else if(phase===4&&hides===2&&once)mark(5,"Returned")
    else mark(0,"Incorrect restore")
})
document.addEventListener("DOMContentLoaded",()=>{
    log.push(document.readyState)
    if(phase===1 && document.getElementById("tail"))mark(2,"Interactive")
})
addEventListener("load",()=>{
    log.push(document.readyState)
    if(phase===2&&log.join(",")==="loading,interactive,async,complete")mark(3,"Ready")
    else mark(0,"Incorrect load")
})
button.addEventListener("click",event=>{
    if(!event.isTrusted)return
    if(phase===1)fetch("/continue")
    if(phase===2)fetch("/finish")
    if(phase===3)location.assign("/blocked")
    if(phase===4)location.assign("/bounce")
})
if(document.readyState==="loading"&&button&&!document.getElementById("tail")){
    const ack=new Image()
    ack.src="/early.png"
    document.body.appendChild(ack)
    mark(1,"Before EOF")
}
</script>`
const tail = '<div id="tail">Tail</div></body></html>'
const next = `<!doctype html><meta charset="utf-8">
<script>
document.addEventListener("click",event=>{
    if(event.isTrusted&&event.target.id==="styled")history.back()
})
</script>
<link rel="stylesheet" href="/held.css"><body><button id="styled">Styled first</button>
<img src="/parsed.png" width="24" height="12">
<script>
const button=document.getElementById("styled")
const styled=getComputedStyle(button).width==="123px"
if(!styled)button.textContent="Unstyled"
</script></body>`

const directory = await mkdtemp(join(tmpdir(), 'domport-s05-ca-'))
const { tls, ca } = await identity(directory).finally(() => rm(directory, { recursive: true, force: true }))
const trace = name => appendFileSync(process.argv[2], JSON.stringify({ name, ms: performance.now() }) + '\n')
const held = new Map()
const seen = new Set()
let phase = 0
function end(path, content, mime) {
  const res = held.get(path)
  if (!res) throw new Error('Gate missing ' + path)
  held.delete(path)
  if (mime) res.setHeader('Content-Type', mime)
  trace('end ' + path)
  res.end(content)
}
function gates() {
  if (phase === 1 && seen.has('/early.png') &&
      ['/continue', '/article', '/hero.png', '/square.woff2', '/delayed.js'].every(k => held.has(k))) {
    phase = 2
    trace('open tail')
    end('/continue', 'ok', 'text/plain')
    end('/article', tail)
  }
  if (phase === 2 && held.has('/finish')) {
    phase = 3
    trace('open async')
    end('/finish', 'ok', 'text/plain')
    end('/square.woff2', font, 'font/woff2')
    end('/hero.png', image, 'image/png')
    end('/delayed.js', 'log.push("async")', 'text/javascript')
  }
  if (phase === 4 && held.has('/held.css') && seen.has('/parsed.png')) {
    phase = 5
    trace('styles blocked')
    setTimeout(() => {
      phase = 6
      end('/held.css', '#styled{display:block;width:123px;height:63px;background-color:#1971c2}', 'text/css')
    }, 1800)
  }
}
const server = createServer(tls, (req, res) => {
  const path = req.url
  trace('request ' + path)
  res.setHeader('Cache-Control', ['/article', '/blocked'].includes(path) ? 'private, max-age=120' : 'no-store')
  if (req.method !== 'GET' || seen.has(path)) {
    trace('error duplicate or method ' + path)
    res.writeHead(409).end()
    return
  }
  seen.add(path)
  held.set(path, res)
  res.on('close', () => { if (!res.writableEnded) trace('error aborted ' + path) })
  if (path === '/article' && phase === 0) {
    phase = 1
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    res.write(initial)
  } else if (path === '/blocked' && phase === 3) {
    phase = 4
    end(path, next, 'text/html; charset=utf-8')
  } else if (path === '/bounce' && phase === 6) {
    // Return before the native UI can process the intermediate commit.
    end(path, '<!doctype html><script>history.back()</script>', 'text/html; charset=utf-8')
  } else if (path === '/early.png' || path === '/parsed.png') {
    end(path, image, 'image/png')
  } else if (!['/continue', '/finish', '/hero.png', '/square.woff2', '/delayed.js', '/held.css'].includes(path)) {
    trace('error unexpected ' + path)
    res.writeHead(404).end()
    held.delete(path)
  }
  gates()
})
server.listen(0, '127.0.0.1', () => {
  const info = { url: 'https://127.0.0.1:' + server.address().port + '/article', ca: ca.toString('ascii') }
  if (process.send) process.send(info)
  else console.log(JSON.stringify(info))
})
function stop() {
  server.closeAllConnections()
  server.close(() => process.exit(0))
}
if (process.send) process.on('disconnect', stop)
else process.stdin.resume().once('end', stop)
