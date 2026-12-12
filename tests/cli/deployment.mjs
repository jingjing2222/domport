import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { dispatch } from '../../packages/cli/index.js'
import { root, json } from '../../examples/rn/native.mjs'

export async function checkDeployment(services = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'domport-rn-ota-'))
  try {
    const file = name => join(directory,name)
    const manifest = file('launch.json')
    const registration = { app:'catalog', channel:'stable', origin:'https://catalog.test',
      mount:'/app/', engine:'0.1.0', abi:1 }
    const inventory = JSON.parse(readFileSync(join(root,'generated/extensions/capability.json')))
    const host = { ...registration, targets:{ android:inventory, ios:inventory } }
    const release = { ...registration, version:1 }
    const { privateKey, publicKey } = generateKeyPairSync('ed25519')
    writeFileSync(file('key.pem'), privateKey.export({ type:'pkcs8', format:'pem' }), { mode:0o600 })
    writeFileSync(file('public.pem'), publicKey.export({ type:'spki', format:'pem' }))
    mkdirSync(file('dist'))
    writeFileSync(file('dist/index.html'), '<!doctype html><h1>Catalog</h1>')
    json(manifest, { host, release, signingKey:'key.pem', publicKey:'public.pem', directory:'dist',
      package:'release.dpk', announcement:'channel.dpc' })
    const send = action => dispatch({ command:'ota', action, manifest }, services)
    const packed = await send('pack')
    assert.deepEqual(await send('verify'), packed)
    const bytes = readFileSync(file('release.dpk'))
    bytes[bytes.length - 1] ^= 1
    writeFileSync(file('release.dpk'), bytes)
    await assert.rejects(send('verify'), /hash mismatch/)
  } finally { rmSync(directory, { recursive:true, force:true }) }
}
