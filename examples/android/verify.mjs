import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

export function verify(rows, sha) {
  const hash = createHash('sha256')
  for (const i of [1, 2, 3]) hash.update(readFileSync('contracts/fixtures/mount-' + i + '.bin'))
  const bundle = hash.digest('hex')
  assert.match(sha, /^[a-f0-9]{40}$/)
  assert.deepEqual(rows.map(r => r.type), ['create', 'tap', 'update', 'destroy'])
  for (const [i, row] of rows.entries()) {
    assert.equal(row.sha, sha)
    assert.equal(row.bundleSha256, bundle)
    assert.equal(row.engine, 'contract')
    assert.equal(row.adapter, 'android-view')
    assert.equal(row.sequence, i + 1)
    assert(BigInt(row.monotonicNs) > (i ? BigInt(rows[i - 1].monotonicNs) : 0n))
    assert.equal(row.surfaceId, '7')
    assert.equal(row.generation, '1')
    assert.equal(row.elementId, '2')
    assert(row.device && row.osBuild && row.runner)
    const d = row.data
    assert.equal(d.provisional, true)
    assert.equal(d.revision, ['1', '1', '2', '3'][i])
    assert.equal(d.class, 'dev.domport.NativeBox')
    assert.equal(d.argb, -16776961)
    assert(d.density > 0 && d.density === rows[0].data.density)
    assert.equal(d.widthPx, Math.round((i < 2 ? 300 : 200) * d.density))
    assert.equal(d.heightPx, Math.round(48 * d.density))
    assert(Number.isInteger(d.identity) && d.identity === rows[0].data.identity)
    assert.equal(d.sameObject, i < 3)
    assert.equal(d.attached, i < 3 ? 1 : 0)
    assert.equal(d.created, 1)
    assert.equal(d.tapCount, i ? 1 : 0)
    if (i) {
      assert.equal(d.target, 2)
      assert.equal(d.tapRevision, 1)
      assert(Math.abs(d.tapX - 25) <= 0.51 / d.density)
      assert(Math.abs(d.tapY - 24) <= 0.51 / d.density)
    }
  }
}
