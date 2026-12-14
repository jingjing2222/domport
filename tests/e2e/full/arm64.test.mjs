import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { generate } from '../../ota/store/generate.mjs'
import { digest } from '../../harness/evidence.mjs'
import { archiveVersionInputs, publicFunctions, verifyExports, verifyVersionProbe, versionTraces } from './arm64.mjs'

test('the production ABI on each slice matches public headers and has no test hooks', () => {
  const api = publicFunctions()
  assert.equal(api.length, 52)
  for (const symbol of ['dp_abi_version', 'dp_configure_remote', 'dp_app_background',
    'dp_flush_with_typography', 'dp_flush_with_language', 'dp_click', 'dp_close']) assert(api.includes(symbol))
  const clean = api.join('\n') + '\n'
  const apple = 'aarch64-apple-ios-sim', android = 'aarch64-linux-android'
  for (const target of [apple, android]) {
    const files = []
    assert.deepEqual(verifyExports(file => { files.push(file); return clean }, target), api)
    assert.deepEqual(files, target === apple
      ? ['aarch64-apple-ios.exports', 'aarch64-apple-ios-sim.exports']
      : ['aarch64-linux-android.exports'])
    for (const file of files) {
      for (const invalid of [clean.replace('dp_close\n', ''), clean + 'dp_close\n',
        clean + 'dp_framework_load\n', clean + 'dp_engine_probe\n', '']) {
        assert.throws(() => verifyExports(name => name === file ? invalid : clean, target), /production ABI/)
      }
    }
  }
})

test('the stored document trace binds both pinned leases and checks each signed release', async t => {
  const out = mkdtempSync(join(tmpdir(), 'arm64-versions-'))
  t.after(() => rmSync(out, { recursive: true, force: true }))
  await generate(out)
  const get = name => readFileSync(join(out, name))
  const ios = versionTraces(get, 'ios')
  const android = versionTraces(get, 'android')
  assert.deepEqual(ios.inventory, android.inventory)
  assert.deepEqual(ios.lines.map(s => s.replace(/^ios /, 'android ')), android.lines)
  for (const version of [1, 2]) {
    const name = version + '.dpk'
    const line = ios.lines[version + 1].split(' ')
    assert.deepEqual(line.slice(0, 4), ['ios', 'version', String(version), digest(get(name))])
    assert.equal(Number(line[4]), get(name).readUInt32LE(4) + 72)
    assert.equal(Number(line[5]), 108)
  }
  for (const version of [1, 2, 3, 4]) {
    const name = version + '.dpk'
    for (const offset of [get(name).readUInt32LE(4) + 8, -1]) {
      const changed = get(name)
      changed[offset < 0 ? changed.length + offset : offset] ^= 1
      assert.throws(() => versionTraces(path => path === name ? changed : get(path), 'ios'),
        offset < 0 ? /file hash mismatch/ : /signature rejected/)
    }
  }
  for (const [a, b] of [[1, 2], [3, 4], [4, 3]]) {
    assert.throws(() => versionTraces(path => get(path === a + '.dpk' ? b + '.dpk' : path), 'android'),
      { code: 'ERR_ASSERTION' })
  }
  assert.throws(() => versionTraces(path => path === 'signing.pub' ? Buffer.alloc(32) : get(path), 'android'))
})

test('ARM64 requires each active signed release, both live leases and final reclamation in order', async t => {
  const out = mkdtempSync(join(tmpdir(), 'arm64-last-reader-'))
  t.after(() => rmSync(out, { recursive: true, force: true }))
  await generate(out)
  const archive = mkdtempSync(join(tmpdir(), 'arm64-signed-'))
  t.after(() => rmSync(archive, { recursive: true, force: true }))
  archiveVersionInputs(out, archive)
  const keep = ['1.dpk', '2.dpk', '3.dpk', '4.dpk', 'signing.pub']
  assert.deepEqual(readdirSync(archive).sort(), keep)
  const get = name => readFileSync(join(archive, name))
  for (const name of keep) assert.deepEqual(get(name), readFileSync(join(out, name)))
  assert.throws(() => archiveVersionInputs(out, archive), { code: 'EEXIST' })
  const pack = version => get(version + '.dpk')
  for (const os of ['ios', 'android']) {
    const { lines, inventory } = versionTraces(get, os)
    assert.deepEqual(lines, [
      os + ' active version 3 ' + digest(pack(3)),
      os + ' active version 4 ' + digest(pack(4)),
      ...[1, 2].map(n => [os, 'version', n, digest(pack(n)), pack(n).readUInt32LE(4) + 72, 108].join(' ')),
      os + ' reclaimed version 2 after the final lease'
    ])
    assert.deepEqual(inventory.map(m => m.version), [1, 2, 3, 4])
  }
})

test('ARM64 checks promotion order and the last release against the signed input from its own run', async t => {
  const dirs = ['ios', 'android'].map(os => mkdtempSync(join(tmpdir(), 'arm64-' + os + '-')))
  t.after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }) })
  for (const d of dirs) await generate(d)
  const [ios, android] = dirs.map(dir => name => readFileSync(join(dir, name)))
  const original = versionTraces(ios, 'ios')
  const peer = versionTraces(android, 'android')
  assert.notDeepEqual(ios('signing.pub'), android('signing.pub'))
  assert.deepEqual(original.inventory, peer.inventory)
  const [third, fourth, one, two, released] = original.lines
  const replay = (rows, newline = '\n') => verifyVersionProbe(name =>
    name === 'O02.stdout' ? Buffer.from(rows.join(newline) + newline) : ios(name), 'ios')
  for (const newline of ['\n', '\r\n']) assert.deepEqual(replay(original.lines, newline), original.inventory)
  const other = peer.lines[0].replace(/^android /, 'ios ')
  assert.notEqual(other, third)
  for (const forged of [
    [one, two], [fourth, third, one, two, released], [third, third, one, two, released],
    [other, fourth, one, two, released], [third, fourth, two, one, released],
    [third, fourth, one, two], [third, fourth, released, one, two],
    [third, fourth, one, two, released, released], [third, fourth, one, two, released + ' '],
    [third, fourth, one, two, released.replace('version 2', 'version 3')]
  ]) assert.throws(() => replay(forged), /O02 ARM64 trace/)
  for (const slot of ['3.dpk', '4.dpk']) {
    assert.throws(() => versionTraces(name => name === slot ? android(name) : ios(name), 'ios'), /signature rejected/)
  }
})
