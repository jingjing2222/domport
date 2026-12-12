import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { generate } from '../../ota/store/generate.mjs'
import { digest } from '../../harness/evidence.mjs'
import { versionTraces } from './arm64.mjs'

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
    const line = ios.lines[version - 1].split(' ')
    assert.deepEqual(line.slice(0, 4), ['ios', 'version', String(version), digest(get(name))])
    assert.equal(Number(line[4]), get(name).readUInt32LE(4) + 72)
    assert.equal(Number(line[5]), 108)
    for (const offset of [9, -1]) {
      const changed = get(name)
      changed[offset < 0 ? changed.length + offset : offset] ^= 1
      assert.throws(() => versionTraces(path => path === name ? changed : get(path), 'ios'))
    }
  }
  assert.throws(() => versionTraces(path => get(path === '1.dpk' ? '2.dpk' : path), 'android'))
  assert.throws(() => versionTraces(path => path === 'signing.pub' ? Buffer.alloc(32) : get(path), 'android'))
})
