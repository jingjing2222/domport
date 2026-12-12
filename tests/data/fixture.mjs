// The process only binds to loopback. No trusted key or cookie is an input.
import { createServer } from 'node:https'
import { gzipSync, brotliCompressSync } from 'node:zlib'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { identity } from '../ota/pack/fixture.mjs'

const directory = await mkdtemp(join(tmpdir(),'domport-network-'))
const servers = []
try {
  const { tls, ca } = await identity(directory)
  let first, second
  const counts = new Map()
  async function serve(req, res) {
    const {pathname,searchParams} = new URL(req.url, first)
    const {headers:h,method:m} = req
    const chunks=[]
    for await (const chunk of req) chunks.push(chunk)
    const body = Buffer.concat(chunks).toString()
    res.setHeader('content-type','text/plain; charset=utf-8')
    res.setHeader('cache-control','no-store')
    const count = (counts.get(req.url) ?? 0) + 1
    counts.set(req.url,count)
    const redirect = (code, location) => { res.writeHead(code,{location}); res.end() }
    const cors = () => {
      res.setHeader('access-control-allow-origin', h.origin ?? first)
      res.setHeader('access-control-allow-credentials','true')
      res.setHeader('access-control-expose-headers','x-visible')
      res.setHeader('x-visible','exposed')
      res.setHeader('x-hidden','private')
    }
    const echo = () => res.end(JSON.stringify({body,method:m,cookie:h.cookie ?? '',
      type:h['content-type'],origin:h.origin,referer:h.referer,authorization:h.authorization,count}))
    switch (pathname) {
      case '/echo': return echo()
      case '/cors':
        cors()
        if (m === 'OPTIONS') {
          if (h.cookie || h.authorization || h.origin !== first ||
              h['access-control-request-headers'] !== 'content-type,x-write' ||
              h['access-control-request-method'] !== 'PUT') return res.writeHead(403).end()
          res.setHeader('access-control-allow-headers','X-Write, Content-Type')
          res.setHeader('access-control-allow-methods','PUT')
          return res.writeHead(204).end()
        }
        return echo()
      case '/wildcard':res.setHeader('access-control-allow-origin','*');return echo()
      case '/twice':res.setHeader('access-control-allow-origin',[first,first]);return echo()
      case '/redirect':return redirect(302,'/echo')
      case '/convert':return redirect(303,'/echo')
      case '/preserve-cross':return redirect(307,second+'/echo')
      case '/preserve':return redirect(307,'/echo')
      case '/cross':return redirect(302,second+'/cors')
      case '/deny':return redirect(302,second+'/echo')
      case '/loop':return redirect(302,'/loop')
      case '/cleartext':return redirect(302,'http://127.0.0.1:1/never')
      case '/frames':res.setHeader('x-frame-options','DENY');return res.end('no')
      case '/set':
        res.setHeader('set-cookie', ['auth=private; Secure; HttpOnly; Path=/; SameSite=Strict',
          'public=value; Path=/; Max-Age=86400; SameSite=Lax','scoped=match; Path=/sub; Secure',
          'cross=visible; SameSite=None; Secure','__Host-bad=bad; Domain=127.0.0.1; Path=/; Secure'])
        return redirect(303,'/echo')
      case '/sub/echo':return echo()
      case '/set-cross':cors();res.setHeader('set-cookie',['guest=yes; Path=/; SameSite=None; Secure','bad=blocked; SameSite=Strict']);return echo()
      case '/late':
        res.write('text-')
        return setTimeout(()=>res.end('후반'),180)
      case '/slow-cookie':
        return setTimeout(()=>{res.setHeader('set-cookie','stale=leak; Path=/');res.end('retired')},240)
      case '/truncated':res.writeHead(200,{'content-length':'400'});res.write('partial');return setTimeout(()=>res.destroy(),35)
      case '/sw.js':
        res.setHeader('content-type','application/javascript')
        return res.end(`
          if(typeof document !== "undefined" || typeof domport !== "undefined" ||
             typeof window !== "undefined" || typeof localStorage !== "undefined") throw new Error("scope")
          const open=()=>new Promise((resolve,reject)=>{
            const req=indexedDB.open('offline-worker',1)
            req.onupgradeneeded=e=>e.target.result.createObjectStore('records').put('installed','flag')
            req.onsuccess=e=>resolve(e.target.result)
            req.onerror=()=>reject(req.error)
          })
          self.addEventListener('install', e => e.waitUntil(Promise.all([
            caches.open('offline').then(cache => cache.addAll(['/api?id=7'])),
            open().then(db=>db.close())
          ])))
          self.addEventListener('activate', e => e.waitUntil(self.clients.claim()))
          self.addEventListener('fetch', e => {
            const path = new URL(e.request.url).pathname
            if(path === '/intercept') e.respondWith(new Response('worker response'))
            if(path === '/restored') e.respondWith(caches.match('/api?id=7'))
            if(path === '/saved') e.respondWith(open().then(db=>new Promise((resolve,reject)=>{
              const cancelled=setTimeout(()=>reject(new Error('retired')),0)
              clearTimeout(cancelled)
              const req=db.transaction('records').objectStore('records').get('flag')
              req.addEventListener('success',event=>{
                if(event.target!==req||event.currentTarget!==req)reject(new Error('wrong receiver'))
                db.close()
                setTimeout(()=>resolve(new Response(event.target.result)),4)
              })
              req.onerror=()=>reject(req.error)
            })))
            if(path === '/match-query'){
              const request=new URL('/api?id=1#unused',e.request.url)
              request.hash=''
              request.searchParams.set('id','55')
              if(!request.href.endsWith('/api?id=55'))throw new Error('URL synchronization')
              e.respondWith(caches.open('offline').then(cache=>cache.match(request.href,{ignoreSearch:true})))
            }
            if(path === '/background'){
              e.respondWith(new Response('immediate'))
              e.waitUntil(Promise.reject(new Error('background failure')))
              e.waitUntil(new Promise(resolve=>setTimeout(resolve,50)).then(async()=>{
                const cache=await caches.open('background')
                await cache.put('/background-saved',new Response('later'))
              }))
            }
            if(path === '/held'){
              e.respondWith(new Response('not held'))
              e.waitUntil(new Promise(()=>{}))
            }
            if(path === '/pass'){
              if(e.request.mode!=='navigate'||e.request.clone().mode!=='navigate'||new Request(e.request).mode!=='same-origin')
                return e.respondWith(new Response('bad mode'))
              e.respondWith(fetch(e.request).then(async r=>new Response('worker:'+await r.text())))
            }
            if(path === '/proxy') e.respondWith(fetch('/api?id=8'))
            if(path === '/fail') e.respondWith(Promise.reject(new Error('network')))
          })
        `)
      case '/pass':return res.end('network')
      case '/bad-sw.js':
        res.setHeader('content-type','application/javascript')
        return res.end("addEventListener('install',e=>e.waitUntil(Promise.reject('failed')))")
      case '/js':
        res.setHeader('content-type','text/javascript')
        return res.end('globalThis.reached=true')
      case '/bad-js':res.setHeader('x-content-type-options','nosniff');return res.end('throw new Error()')
      case '/gzip':res.setHeader('content-encoding','gzip');return res.end(gzipSync('한😀'))
      case '/brotli':res.setHeader('content-encoding','br');return res.end(brotliCompressSync('한😀'))
      case '/mutable':
        if(m==='GET') res.setHeader('cache-control','private,max-age=600')
        if(h['x-error'])return res.writeHead(409).end()
        if(h['x-related'])res.setHeader('content-location','/related')
        return res.end(String(count))
      case '/related':
      case '/max':res.setHeader('cache-control','private,max-age=600');return res.end(String(count))
      case '/fresh':
      case '/by-source':
        res.setHeader('cache-control','public,max-age=600')
        if (pathname==='/by-source') res.setHeader('vary','Accept, ReFeReR')
        return res.end(String(count))
      case '/vary':res.setHeader('cache-control','max-age=600');res.setHeader('vary','*');return res.end(String(count))
      case '/revalidate':
        res.setHeader('etag','"abc"')
        if (h['if-none-match']==='"abc"') {
          res.setHeader('x-revalidated','yes')
          res.setHeader('cache-control','max-age=600')
          return res.writeHead(304).end()
        }
        res.setHeader('cache-control','no-cache')
        return res.end('original')
      case '/api':return res.end('online:'+searchParams.get('id'))
      case '/status':return res.writeHead(404,{'content-type':'text/html'}).end('<h1>missing</h1>')
      default:return res.writeHead(404).end('missing')
    }
  }
  async function listen(host) {
    const server=createServer(tls,(req,res)=>serve(req,res).catch(error=>res.destroy(error)))
    servers.push(server)
    await new Promise((resolve,reject)=>server.once('error',reject).listen(0,'127.0.0.1',resolve))
    return 'https://'+host+':'+server.address().port
  }
  first=await listen('127.0.0.1')
  second=await listen('localhost')
  process.stdout.write(JSON.stringify({first,second,ca:ca.toString()})+'\n')
  for await (const _ of process.stdin) { break }
} finally {
  for (const server of servers) {server.close();server.closeAllConnections()}
  await rm(directory,{recursive:true,force:true})
}
