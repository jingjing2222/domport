import assert from 'node:assert/strict'
import { createPublicKey } from 'node:crypto'
import { constants, copyFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { names } from '../../../examples/frameworks/build.mjs'
import { verifyPackage } from '../../../packages/ota/index.js'
import { artifact, digest, runners } from '../../harness/evidence.mjs'
import { baseline } from '../../ota/pack/fixture.mjs'
import { checkSnapshots, normalized } from '../../frameworks/checks.mjs'

const orders = ['P02', 'P07', 'P08', 'P13', 'W05', 'W10', 'W11', 'O02', 'W06']
const idl = ['bindings', 'events', 'mutations', 'streaming', 'scheduling', 'modules', 'workers',
  'framework', 'react mount', 'react hydrate', 'vue mount', 'vue hydrate']
const isolation = ['admission', 'ordinary', 'realm', 'lifetime', 'partitions', 'limits', 'frames', 'dom_limits']
const bundled = path => readFileSync(new URL('../../../' + path, import.meta.url))

function network(platform) {
  return [
    'PASS URL, cookie and same-document history in QuickJS',
    'PASS service worker installation, interception, activation failure and offline revisit',
    'PASS native QuickJS Fetch, XHR, streams, CORS, clone, timeout, abort and replacement',
    'PASS TLS, redirect method/body/headers, CORS preflight/opaque, frame and mixed content',
    'PASS CSP, SRI strongest digest, MIME and decompressed incremental response',
    'PASS actual-target cookies, HttpOnly, SameSite, account partition and HTTP validators',
    'PASS storage isolation, rollback, session and generation cancellation on ' + platform
  ]
}

const storeVersions = [1, 2, 3, 4]

export function archiveVersionInputs(source, out) {
  for (const file of ['signing.pub', ...storeVersions.map(n => n + '.dpk')]) {
    copyFileSync(join(source, file), join(out, file), constants.COPYFILE_EXCL)
  }
}

export function versionTraces(bytes, platform) {
  const prefix = Buffer.from('302a300506032b6570032100', 'hex')
  const key = bytes('signing.pub')
  assert.equal(key.length, 32)
  const publicKey = createPublicKey({ key: Buffer.concat([prefix, key]), format: 'der', type: 'spki' })
  const registration = JSON.parse(bundled('generated/extensions/capability.json'))
  const host = { ...baseline, targets: { ios: registration, android: registration } }
  const active = [], pinned = [], inventory = []
  for (const version of storeVersions) {
    const data = bytes(version + '.dpk')
    const { manifest, sha256 } = verifyPackage(data, { publicKey, host })
    assert.equal(manifest.version, version)
    if (version > 2) {
      active.push([platform, 'active version', version, sha256].join(' '))
    } else {
      const scripts = manifest.files.filter(file => ['version.js', 'lazy.js'].includes(file.path))
      assert.equal(scripts.length, 2)
      const n = scripts.reduce((total, file) => total + file.size, 0)
      assert(n > 0 && n < 1024)
      pinned.push([platform, 'version', version, sha256, data.readUInt32LE(4) + 72, n].join(' '))
    }
    // Each role uses an isolated signing key. Compare the complete signed
    // manifest and every resource digest across roles, excluding the signature.
    inventory.push(manifest)
  }
  // The probe promotes 3 and 4 before reading the older pinned documents.
  // The final release of the cloned lease permits collection of version 2.
  const reclaimed = platform + ' reclaimed version 2 after the final lease'
  return { lines: [...active, ...pinned, reclaimed], inventory }
}

export function verifyVersionProbe(bytes, platform) {
  const { lines, inventory } = versionTraces(bytes, platform)
  const trace = bytes('O02.stdout').toString().replace(/\r?\n$/, '').split(/\r?\n/)
  assert.deepEqual(trace, lines, 'O02 ARM64 trace')
  return inventory
}

function frameworks(read, lines) {
  const log = read('W06.stderr')
  for (const [kind, minimum] of [['document', 4 << 20], ['worker', 2 << 20]]) {
    const size = Number(log.match(new RegExp('native stack ' + kind + ' ([0-9]+)'))?.[1])
    assert(size >= minimum, 'Missing ' + kind + ' stack bounds')
  }
  assert.match(log, /document and worker recursion stopped; both recovered/)
  const browsers = JSON.parse(read('references/references.json'))
  const assets = JSON.parse(read('references/assets/assets.json'))
  assert.deepEqual(Object.keys(assets).sort(), [...names].sort())
  const rows = lines.map(line => JSON.parse(line))
  assert.equal(rows.length, names.length)
  for (const [i, name] of names.entries()) {
    const raw = read('references/assets/' + name + '.json')
    assert.equal(digest(raw), assets[name].digest)
    const source = JSON.parse(raw)
    assert.equal(source.name, name)
    for (const [path, hash] of Object.entries(assets[name].hashes)) assert.equal(digest(source.files[path]), hash)
    assert.deepEqual(normalized(browsers.chromium[name].report), normalized(browsers.webkit[name].report))
    checkSnapshots(rows[i], { ...source, ...assets[name] }, browsers)
  }
  return rows
}

// No fixture, observer or measurement headers belong in this list.
const interfaces = ['accessibility', 'extensions', 'forms', 'images', 'pointer', 'recovery', 'remote', 'sources', 'text']
export function publicFunctions() {
  const headers = ['contracts/include/domport.h',
    ...interfaces.map(id => 'crates/domport-ffi/src/' + id + '/domport_' + id + '.h')]
  const expected = headers.flatMap(name => {
    const body = bundled(name).toString().replace(/\/\*[\s\S]*?\*\//g, '')
    const symbols = Array.from(body.matchAll(/^[\w\s*]+?\b(dp_\w+)\s*\(/gm), match => match[1])
    assert(symbols.length > 0, name)
    return symbols
  }).sort()
  assert.equal(new Set(expected).size, expected.length, 'Duplicate public C declaration')
  return expected
}

export function verifyExports(read, target) {
  const expected = publicFunctions()
  const slices = target === 'aarch64-apple-ios-sim' ? ['aarch64-apple-ios', target] : [target]
  for (const slice of slices) {
    const actual = read(slice + '.exports').trimEnd().split(/\r?\n/)
    assert.deepEqual(actual, expected, slice + ' production ABI')
  }
  return expected
}

export function verifyArm64(out, platform) {
  assert(['ios', 'android'].includes(platform))
  const ios = platform === 'ios'
  const target = ios ? 'aarch64-apple-ios-sim' : 'aarch64-linux-android'
  const inputs = {}
  const bytes = path => {
    const data = artifact(out, 'arm64/' + path)
    inputs[path] = digest(data)
    return data
  }
  const read = path => bytes(path).toString()
  const lines = path => read(path).trimEnd().split(/\r?\n/)
  const abi = verifyExports(read, target)
  const runtime = lines('runtime')
  assert.equal(runtime.length, 1)
  if (ios) {
    assert(runtime[0].startsWith('-- iOS ' + runners.ios.simulator.os + ' -- '))
    assert.match(runtime[0], /\([0-9A-F-]{36}\) \(Booted\)\s*$/i)
  } else assert(runners.android.avdImages.some(image => image.abi === 'arm64-v8a' && image.fingerprint === runtime[0]))
  const binaries = lines('binaries').map(row => row.split(' '))
  assert.deepEqual(binaries.map(([id]) => id), orders)
  for (const entry of binaries) {
    assert.equal(entry.length, 3)
    assert.equal(entry[1], target)
    assert.match(entry[2], /^[0-9a-f]{64}$/)
  }
  assert.equal(new Set(binaries.map(entry => entry[2])).size, orders.length)
  const bundle = ['standard', 'extensions'].map(name => {
    const file = path => digest(bundled('examples/web/assets/' + name + '/' + path))
    return [name, file('app.js'), file('domport.requires.json')].join(' ')
  })
  const mount = number => bundled('contracts/fixtures/mount-' + number + '.bin').length
  const releases = verifyVersionProbe(bytes, platform)
  const expected = {
    P02: ['QuickJS document-double before=300 after=200 jobs=1 closed=true'],
    P07: ['DPM1 create ' + mount(1) + ' bytes, update ' + mount(2) + ' bytes, 300 to 200 CSS px, generation 2',
      'PASS C ABI 32 full QuickJS/DOM cycles, replacement, stale input, discard, release after close'],
    P08: ['PASS extension ABI target=' + (ios ? 1 : 2) + ' two haptics requests, probe=' + (ios ? 2 : 3) +
      ', denied, cancelled, stale, closed'],
    P13: bundle.map(line => platform + ' ' + line),
    W05: idl.map(name => platform + ' ' + name),
    W10: isolation.map(name => platform + ' ' + name),
    W11: network(platform)
  }
  for (const [id, value] of Object.entries(expected)) assert.deepEqual(lines(id + '.stdout'), value, id + ' ARM64 trace')
  const snapshots = frameworks(read, lines('W06.stdout'))
  return { inputs, target, orders, abi, parity: digest(JSON.stringify({ abi, bundle, snapshots, releases })) }
}
