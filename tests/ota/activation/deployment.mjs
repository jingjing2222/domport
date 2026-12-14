import assert from 'node:assert/strict'
import { once } from 'node:events'
import { rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { channelPath, deployment, packagePath, publicKeyBytes, signChannel } from '../../../packages/ota/index.js'
import { baseline, identity, withBuild } from '../pack/fixture.mjs'

// Both releases execute through the registered document path. Only the
// initial and tapped widths differ. Neither release code nor metadata sends
// a success receipt to the application.
function html(width) {
  return '<!doctype html><html><head><meta charset="utf-8"></head><body style="margin:0"><script>' +
    'const card=document.createElement("div");' +
    'card.style.width="' + width + 'px";card.style.height="48px";card.style.backgroundColor="blue";' +
    'document.body.appendChild(card);if(card.offsetWidth!==' + width + ')throw Error("entry");' +
    'card.addEventListener("click",()=>{card.style.width="' + (width - 50) + 'px";' +
    'if(card.offsetWidth!==' + (width - 50) + ')throw Error("tap")})</script></body></html>'
}

export async function serveRegistered(assets, target, run) {
  assert(['ios', 'android'].includes(target))
  await withBuild(async ctx => {
    await rm(ctx.dist, { recursive: true })
    const release = async (version, width) => {
      await ctx.put('index.html', html(width))
      return ctx.build({ release: { ...ctx.release, version }, headers: {
        'index.html': [['content-security-policy', "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'"]]
      } })
    }
    const first = await release(1, 300)
    const second = await release(2, 180)
    const { tls, ca } = await identity(ctx.directory)
    const { server, publish } = deployment({ tls, ...ctx, rollbackKey: ctx.rollback.publicKey })
    publish(first.bytes, signChannel(first, ctx))
    publish(second.bytes, signChannel(second, ctx))
    const requests = []
    server.prependListener('request', (request, response) => {
      const row = { url: request.url, method: request.method, authenticated: Boolean(request.headers.authorization),
        cookies: Boolean(request.headers.cookie) }
      requests.push(row)
      response.on('finish', () => { row.status = response.statusCode })
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    try {
      const port = server.address().port
      const config = {
        format: 1, ...baseline, account: 'test-profile', target, registrations: [],
        signingKey: publicKeyBytes(ctx.publicKey).toString('hex'),
        approvalKey: publicKeyBytes(ctx.rollback.publicKey).toString('hex'),
        bundle: first.sha256, quota: 16 << 20, endpoint: 'https://127.0.0.1:' + port,
        loopbackCa: ca.toString()
      }
      await writeFile(join(assets, 'registration.json'), JSON.stringify(config), { flag: 'wx' })
      await writeFile(join(assets, 'bundled.dpk'), first.bytes, { flag: 'wx' })
      await run({ port, requests, bundled: first.sha256, candidate: second.sha256,
        channel: channelPath(ctx.host), package: packagePath(second.sha256) })
    } finally { server.closeAllConnections(); server.close() }
  })
}
