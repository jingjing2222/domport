import assert from 'node:assert/strict'
import { once } from 'node:events'
import { rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:https'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { channelPath, deployment, packagePath, publicKeyBytes, signChannel } from '../../../../packages/ota/index.js'
import { baseline, identity, withBuild } from '../../pack/fixture.mjs'

const html = '<!doctype html><html><head><meta charset="utf-8">' +
  '<link rel="stylesheet" href="card.css"></head><body style="margin:0">' +
  '<div id="card"></div><script src="card.js"></script></body></html>'
const policy = "default-src 'none'; style-src 'self' 'unsafe-inline'; script-src 'self'"
const styles = width => '#card{width:' + width + 'px;height:48px;background-color:blue}'
// The same generated client bytes run in every case. The reader has one
// real method. Its direct HTTPS counterpart and the catalog have none.
async function cardClient() {
  const source = `
    import { haptics } from './packages/haptics/index.js'
    const card = document.getElementById('card')
    const width = card.offsetWidth
    const signedReader = width === 180
    if (haptics.selectionChanged.isSupported() !== signedReader) throw Error('grant')
    card.addEventListener('click', async () => {
      const result = await haptics.selectionChanged()
      if (signedReader ? result.status !== 'ok' :
          result.status !== 'unavailable' || result.reason !== 'unsupported') throw Error('provider')
      card.style.width = (width - 50) + 'px'
      if (card.offsetWidth !== width - 50) throw Error('tap')
    })
  `
  const output = await build({bundle:true,write:false,format:'iife',platform:'browser',
    stdin:{resolveDir:fileURLToPath(new URL('../../../../',import.meta.url)),contents:source}})
  return output.outputFiles[0].text
}
const listen = async server => {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return 'https://127.0.0.1:' + server.address().port
}
const stop = server => {
  if (server.listening) server.close()
  server.closeAllConnections()
}

// The update listener for the bundled application is stopped before either
// host starts. The second listener is stopped immediately after sending the
// first installation. A separate listener owns the ordinary URL profile.
export async function serve(assets, target, run) {
  assert(['ios', 'android'].includes(target))
  await withBuild(async ctx => {
    const { tls, ca } = await identity(ctx.directory)
    const requests = []
    const script = await cardClient()
    function log(server, kind) {
      server.prependListener('request', (req, res) => {
        const row = { kind, method:req.method, url:req.url, authenticated:!!req.headers.authorization,
          cookies:!!req.headers.cookie }
        requests.push(row)
        res.on('finish', () => { row.status = res.statusCode })
      })
    }
    const web = createServer(tls, (req, res) => {
      const item = new Map([['/app/', ['text/html', html]], ['/app/index.html', ['text/html', html]],
        ['/app/card.css', ['text/css', styles(240)]], ['/app/card.js', ['text/javascript', script]]]).get(req.url)
      if (!item) return res.writeHead(404).end()
      res.writeHead(200, { 'Content-Type':item[0], 'Content-Security-Policy':policy, 'Cache-Control':'no-store' })
      res.end(item[1])
    })
    const servers = [web]
    try {
      const origin = await listen(web)
      log(web, 'web')
      await rm(ctx.dist, { recursive:true })
      async function publish(info, version, width) {
        const host = { ...ctx.host, ...info }
        await ctx.put('index.html', html)
        await ctx.put('card.css', styles(width))
        await ctx.put('card.js', script)
        const granted = info.app === 'reader'
        const registrations = granted ? [{capability:'domport.haptics',id:1,major:1,minor:0,access:'allowed'}] : []
        const requires = {format:1,features:granted ?
          [{id:'domport.haptics',major:1,minMinor:0,required:true,methods:[1]}] : []}
        const release = await ctx.build({ host, release:{...ctx.release, ...info, version, requires},
          headers:{'index.html':[['content-security-policy', policy]]} })
        const { server, publish } = deployment({ tls, ...ctx, host, rollbackKey:ctx.rollback.publicKey })
        servers.push(server)
        publish(release.bytes, signChannel(release, { ...ctx, host }))
        const endpoint = await listen(server)
        log(server, info.app)
        const config = {format:1, ...baseline, ...info, account:'test-profile', target, registrations,
          signingKey:publicKeyBytes(ctx.publicKey).toString('hex'),
          approvalKey:publicKeyBytes(ctx.rollback.publicKey).toString('hex'),
          quota:16<<20, endpoint, loopbackCa:ca.toString() }
        return {host, server, release, config}
      }
      const first = await publish({ app:'catalog' }, 1, 300)
      const second = await publish({ app:'reader', origin }, 2, 180)
      stop(first.server)
      assert(!first.server.listening)
      const path = packagePath(second.release.sha256)
      second.server.on('request', (req,res) => {
        if (req.url === path) res.on('finish', () => {
          second.server.close()
          second.server.closeIdleConnections()
        })
      })
      const input = {catalog:{...first.config, bundle:first.release.sha256},
        reader:second.config, url:origin + '/app/index.html', ca:ca.toString()}
      await writeFile(join(assets, 'entry.json'), JSON.stringify(input), {flag:'wx'})
      await writeFile(join(assets, 'bundled.dpk'), first.release.bytes, {flag:'wx'})
      await run({requests, url:input.url, bundled:first.release.sha256, acquired:second.release.sha256,
        channel:channelPath(second.host), package:path,
        offline:() => !first.server.listening && !second.server.listening})
    } finally { for (const server of servers) stop(server) }
  })
}
