import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readRows } from '../../examples/rn/native.mjs'
import { validate } from '../../packages/cli/results.js'

export function rejectAlteredEvidence(out, metadata) {
  const work = mkdtempSync(join(tmpdir(), 'domport-rn-negative-'))
  try {
    const rows = readRows(readFileSync(join(out, 'trace.jsonl')))
    for (const key of ['1-before','1-after','2-before','2-after','closed']) {
      writeFileSync(join(work, key + '.png'), readFileSync(join(out, key + '.png')))
    }
    const write = data => writeFileSync(join(work,'trace.jsonl'), data.map(v => JSON.stringify(v) + '\n').join(''))
    let rejected = 0
    const reject = (changed, reason) => {
      write(changed)
      assert.throws(() => validate(work, metadata), { code:'ERR_ASSERTION' }, reason)
      rejected++
    }
    for (const type of ['tap','ack','loaded','mount','removed','closed','presented']) {
      reject(rows.filter(e => e.type !== type), 'Expected missing ' + type + ' to fail')
    }
    reject(rows.map(e => e.type === 'frame' && e.revision === 2 ? { ...e, identity:'stale' } : e), 'Replaced view')
    reject(rows.map(({ host, ...e }) => e), 'Missing host')
    reject(rows.map(e => e.type === 'closed' ? { ...e, generation:1 } : e), 'Old document closed')
    reject(rows.map(e => e.type === 'frame' ? { ...e, width:1 } : e), 'Different layout')
    reject([...rows, { ...rows[0] }], 'Message after shutdown')
    reject([rows.find(e => e.type === 'disposed'), ...rows.filter(e => e.type !== 'disposed')], 'Premature disposal')
    reject(rows.flatMap(e => e.type === 'disposed' ? [e, { ...rows.find(r => r.type === 'tap'), generation:3 }] : [e]),
      'Third document tapped')
    const early = rows.find(e => e.type === 'ack' && e.revision === 2)
    reject(rows.flatMap(e => e === early ? [] : e.type === 'tap' && e.generation === early.generation
      ? [e, early] : [e]), 'Acknowledged before resize')
    write(rows)
    writeFileSync(join(work,'1-after.png'), readFileSync(join(out,'1-before.png')))
    assert.throws(() => validate(work, metadata), /Composited pixels/)
    return rejected + 1
  } finally { rmSync(work, { recursive:true, force:true }) }
}
