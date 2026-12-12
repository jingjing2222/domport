import assert from 'node:assert/strict'
import { createPrivateKey, createPublicKey } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'

// Only the linked native recovery controller can inspect or select installed app versions.
// The manifest is data. It cannot nominate an executable or JavaScript module.
async function linked(path, feature) {
  const module = new URL(path, import.meta.url)
  if (!existsSync(module)) throw new Error('Unavailable ' + feature)
  return import(module.href)
}

export async function ota({ action, manifest }, services) {
  if (action === 'status' || action === 'activate') {
    const recovery = services.recovery ?? await linked('../../integrations/ota/cli.mjs', 'native recovery controller')
    return recovery[action]({ manifest:resolve(manifest) })
  }
  const tool = services.ota ?? await linked('../ota/index.js', 'OTA deployment tooling')
  const config = JSON.parse(readFileSync(manifest))
  const path = key => resolve(dirname(manifest), config[key])
  const read = key => readFileSync(path(key))
  const { host, release, headers } = config
  if (action === 'pack') {
    const privateKey = createPrivateKey(read('signingKey'))
    const artifact = await tool.pack({ directory:path('directory'), release, host, privateKey, headers })
    const channel = tool.signChannel(artifact, { host, privateKey })
    writeFileSync(path('package'), artifact.bytes, { flag:'wx' })
    writeFileSync(path('announcement'), channel, { flag:'wx' })
    return { sha256:artifact.sha256, version:artifact.manifest.version, bytes:artifact.bytes.length }
  }
  const publicKey = createPublicKey(read('publicKey'))
  const bytes = read('package')
  const announcement = read('announcement')
  if (action === 'verify') {
    const pkg = tool.verifyPackage(bytes, { publicKey, host })
    const channel = tool.verifyChannel(announcement, { publicKey, host })
    assert.ok(channel.sha256 === pkg.sha256 && channel.version === pkg.manifest.version &&
      channel.size === bytes.length, 'Package and channel mismatch')
    return { sha256:pkg.sha256, version:pkg.manifest.version, bytes:bytes.length }
  }
  assert.equal(action, 'serve')
  const { server, publish } = tool.deployment({ host, publicKey,
    tls:{ key:read('tlsKey'), cert:read('tlsCertificate') } })
  const published = publish(bytes, announcement)
  const port = config.port ?? 0
  assert.ok(Number.isInteger(port) && port >= 0 && port <= 65535)
  server.listen(port, '127.0.0.1')
  await once(server, 'listening')
  return { ...published, port:server.address().port }
}
