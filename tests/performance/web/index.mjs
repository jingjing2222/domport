import assert from 'node:assert/strict'
import { createPrivateKey, X509Certificate } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { withReferenceBrowsers } from '../../harness/services.mjs'
import { certificates } from '../../sites/wordpress/gateway.mjs'
import { cases } from '../../sites/wordpress/site.mjs'
import { documents, frameworks, wordpress } from './capture.mjs'
import { digest, canonical } from './visual.mjs'

export const webScenes = ['react-tooltip','vue-hydration','plain-mpa','streaming','wordpress']
export const webKeys = [...webScenes.slice(0, 4), ...cases.map(key => 'wordpress/' + key)]
const pins = file => JSON.parse(readFileSync(new URL('../../../contracts/matrix/' + file + '.json', import.meta.url)))
const privateFile = (path, bytes) => writeFileSync(path, bytes, { flag: 'wx', mode: 0o600 })
const text = value => JSON.stringify(value) + '\n'

function save(assets, data) {
  const { scene, site, routes, origin, entry, view, source } = data
  const url = new URL(origin)
  assert.equal(url.origin, origin)
  assert.equal(url.protocol, 'https:')
  assert.equal(url.hostname, '127.0.0.1')
  assert.ok(Number(url.port) >= 1024)
  const key = site ? 'wordpress/' + site : scene
  const network = scene === 'streaming' ? 'tail-held' : 'loopback'
  const files = routes.map(({ body, ...record }) => {
    const path = join(assets, 'blobs', record.sha256)
    if (!existsSync(path)) privateFile(path, body)
    else assert.ok(readFileSync(path).equals(body))
    return record
  })
  assert.equal(new Set(files.map(record => record.routeSHA256)).size, files.length)
  const resources = files.map(({ method, status, routeSHA256, headersSHA256, scheduleSHA256, schedule, bytes, sha256 }) =>
    ({ method, status, routeSHA256, headersSHA256, scheduleSHA256, bytes, sha256,
      chunks: schedule.length, lastAtMs: schedule.at(-1).atMs }))
  const payloadSHA256 = digest(canonical(resources))
  for (const frame of [view.first, view.before, view.after].filter(Boolean)) {
    for (const item of [...frame.items, ...frame.content]) {
      if (item.kind !== 'image') continue
      const image = files.find(r => origin + r.route === item.source)
      assert.ok(image, 'Missing image from replay graph')
      item.sha256 = image.sha256
      delete item.source
    }
  }
  const fonts = files.filter(r => /\.woff2?(?:\?|$)/i.test(r.route))
  view.fonts = fonts.flatMap(r => {
    const families = new Set(view.fontSources.filter(face => face.url === origin + r.route).map(face => face.family))
    assert.ok(families.size, 'A downloaded font lacks a matching loaded CSS face')
    return [...families].sort().map(family => ({ sha256: r.sha256, bytes: r.bytes, family,
      format: /\.woff2/i.test(r.route) ? 'woff2' : 'woff' }))
  })
  delete view.fontSources
  if (site) assert.ok(view.fonts.some(font => font.family === 'Trail Sans'))
  view.systemFontDigestsRequired = true
  const metadata = { key, scene, originSHA256: digest(canonical({ origin, entry })), apiDelayMs: 0, waitsForAPI: false, ...(site ? { site } : {}), network, payloadSHA256, view, resources, source,
    api: scene === 'vue-hydration' || scene === 'react-tooltip' ? 'one post after press' : 'none',
    profile: { cold: 'fresh profile', warm: 'one full same-profile prime before entry' } }
  const replay = { key, scene, network, payloadSHA256, originSHA256: metadata.originSHA256, origin, port: Number(url.port), entry, routes: files }
  return { metadata, replay }
}

function tlsIdentity(tls) {
  const leaf = new X509Certificate(tls.cert)
  assert.ok(leaf.verify(new X509Certificate(tls.ca).publicKey))
  assert.ok(leaf.checkPrivateKey(createPrivateKey(tls.key)))
  assert.equal(leaf.checkIP('127.0.0.1'), '127.0.0.1')
  return { caSHA256: digest(tls.ca), leafSHA256: digest(leaf.raw),
    notBefore: leaf.validFromDate.toISOString(), notAfter: leaf.validToDate.toISOString() }
}

function install(assets, manifest, records, tls) {
  const { sha, stage, platform, scenes, identity } = manifest
  privateFile(join(assets, 'ca.pem'), tls.ca)
  privateFile(join(assets, 'web.json'), text({ protocol: 1, sha, stage, platform, caSHA256: identity.caSHA256,
    certificate: new X509Certificate(tls.cert).raw.toString('base64'),
    key: createPrivateKey(tls.key).export({ type: 'pkcs8', format: 'der' }).toString('base64'), scenes: records }))
  privateFile(join(assets, 'views.json'), text(scenes))
}

// A full device matrix can outlive a single leaf. Make an independent copy
// for one cell, preserving origin, graph, timings, views and candidate identity.
// No peer accepts a prior cell's CA, and no running cell is changed in place.
export function renewWebIdentity({ assets: source, manifest: original }) {
  assert.ok(isAbsolute(source))
  const read = (...path) => {
    const file = join(source, ...path)
    assert.ok(lstatSync(file).isFile() && (lstatSync(file).mode & 0o077) === 0, 'Private regular asset required')
    return readFileSync(file)
  }
  const config = JSON.parse(read('web.json'))
  for (const field of ['protocol','sha','stage','platform','caSHA256']) assert.equal(config[field], original[field])
  assert.equal(digest(read('ca.pem')), original.identity.caSHA256)
  assert.equal(digest(Buffer.from(config.certificate, 'base64')), original.identity.leafSHA256)
  assert.equal(digest(read('views.json')), digest(text(original.scenes)))
  assert.deepEqual(Object.keys(config.scenes).sort(), Object.keys(original.scenes).sort())
  const assets = mkdtempSync(join(tmpdir(), 'domport-web-cell-'))
  const dispose = () => rmSync(assets, { force: true, recursive: true })
  try {
    mkdirSync(join(assets, 'blobs'), { mode: 0o700 })
    const seen = new Set()
    for (const [key, scene] of Object.entries(original.scenes)) {
      const record = config.scenes[key]
      assert.equal(record.key, key)
      assert.equal(record.originSHA256, scene.originSHA256)
      assert.equal(record.payloadSHA256, scene.payloadSHA256)
      assert.equal(record.routes.length, scene.resources.length)
      assert.equal(digest(canonical(scene.resources)), scene.payloadSHA256)
      assert.equal(digest(canonical({ origin: record.origin, entry: record.entry })), scene.originSHA256)
      for (const [i, route] of record.routes.entries()) {
        const resource = scene.resources[i]
        const actual = { ...route, chunks: route.schedule.length, lastAtMs: route.schedule.at(-1).atMs }
        for (const [field, pin] of Object.entries(resource)) assert.equal(actual[field], pin)
        assert.equal(digest(route.method + ' ' + route.route), resource.routeSHA256)
        assert.equal(digest(canonical(route.headers)), resource.headersSHA256)
        assert.equal(digest(canonical(route.schedule)), resource.scheduleSHA256)
        const { sha256 } = resource
        assert.match(sha256, /^[a-f0-9]{64}$/)
        if (!seen.has(sha256)) {
          const bytes = read('blobs', sha256)
          assert.equal(digest(bytes), sha256)
          assert.equal(bytes.length, resource.bytes)
          privateFile(join(assets, 'blobs', sha256), bytes)
          seen.add(sha256)
        }
      }
    }
    const tls = certificates()
    const identity = tlsIdentity(tls)
    assert.notEqual(identity.caSHA256, original.identity.caSHA256)
    assert.notEqual(identity.leafSHA256, original.identity.leafSHA256)
    const manifest = { ...original, caSHA256: identity.caSHA256, identity }
    install(assets, manifest, config.scenes, tls)
    return { assets, manifest, scenes: manifest.scenes, identity, dispose }
  } catch (error) { dispose(); throw error }
}

async function prepare({ out, stage, platform, sha, viewport }, selected, rehearsal) {
  assert.match(sha, /^[a-f0-9]{40}$/)
  assert.ok(['ios','android'].includes(platform) && typeof stage === 'string' && stage && isAbsolute(out))
  assert.ok([viewport.width, viewport.height].every(n => Number.isInteger(n) && n > 0 && n <= 4096))
  assert.ok(Number.isFinite(viewport.scale) && viewport.scale > 0 && viewport.scale <= 8)
  assert.ok(selected.length && selected.every(key => webKeys.includes(key)))
  mkdirSync(out, { recursive: true })
  const assets = mkdtempSync(join(tmpdir(), 'domport-web-scene-'))
  const dispose = () => rmSync(assets, { force: true, recursive: true })
  try {
    mkdirSync(join(assets, 'blobs'), { mode: 0o700 })
    const scenes = {}, records = {}
    const tls = certificates()
    const engine = platform === 'ios' ? 'webkit' : 'chromium'
    await withReferenceBrowsers(async (browser, name) => {
      if (name !== engine) return
      const settings = { browser, viewport, tls, work: assets }
      const add = data => {
        const { metadata, replay } = save(assets, data)
        scenes[metadata.key] = metadata
        records[metadata.key] = replay
      }
      if (selected.some(key => webKeys.slice(0, 2).includes(key))) {
        for (const data of await frameworks(settings)) if (selected.includes(data.scene)) add(data)
      }
      if (selected.some(key => webKeys.slice(2, 4).includes(key))) {
        for (const data of await documents(settings)) if (selected.includes(data.scene)) add(data)
      }
      for (const key of cases) {
        if (selected.includes('wordpress/' + key)) add(await wordpress(settings, key))
      }
    })
    assert.deepEqual(Object.keys(scenes).sort(), selected.toSorted())
    rmSync(join(assets, 'frameworks'), { force: true, recursive: true })
    const identity = tlsIdentity(tls)
    const manifest = { protocol: 1, purpose: rehearsal ? 'rehearsal' : 'physical trial inputs', sha, stage, platform,
      viewport, dependencies: pins('sites').web, engine, reference: pins('browsers').engines[engine],
      caSHA256: identity.caSHA256, identity, scenes }
    install(assets, manifest, records, tls)
    privateFile(join(out, rehearsal ? 'web-rehearsal.json' : 'web-scenes.json'), text(manifest))
    return { assets, manifest, scenes, identity, dispose }
  } catch (error) { dispose(); throw error }
}

// Inputs are neither trials nor performance verdicts. The physical host
// consumes private assets and copies only the public descriptor to evidence.
export function prepareWeb(options) {
  return prepare(options, webKeys, false)
}

// A subset has a different file name and label and is never an acceptance input.
export function rehearseWeb(options, selected) {
  return prepare(options, selected, true)
}
export { verifyWebTrial } from './verify.mjs'
