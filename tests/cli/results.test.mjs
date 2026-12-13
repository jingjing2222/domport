import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createRequire } from 'node:module'
import { validate } from '../../packages/cli/results.js'

const { PNG } = createRequire(new URL('../../packages/cli/package.json', import.meta.url))('pngjs')

// Small, independent trace for negative tests. Real host runs keep their
// original pixels and trace and are checked again by the same verifier.
function recording(t, platform = 'android') {
  const folder = mkdtempSync(join(tmpdir(), 'domport-results-'))
  t.after(() => rmSync(folder, { recursive:true, force:true }))
  const ios = platform === 'ios'
  const events = []
  const frame = (name, width) => {
    const png = new PNG({ width:320, height:50 })
    png.data.fill(255)
    for (let p = 0; p < png.data.length; p += 4) {
      if (p / 4 % png.width < width) png.data[p] = png.data[p + 1] = 0
    }
    writeFileSync(join(folder, name + '.png'), PNG.sync.write(png))
  }
  let generation = 0
  const add = (type, data = {}) => events.push({ type, generation, surfaceId:'42',
    host:ios ? 'ObjectIdentifier(0x700)' : 7, monotonicNs:String(events.length + 10), ...data })
  for (const g of [1,2]) {
    add('receipt')
    generation = g
    add('loaded')
    for (const revision of [1,2]) {
      const width = revision === 1 ? 300 : 200
      add('width-read', { node:7, read:revision, width, synchronous:true })
      if (revision === 1) add('mount', { revision })
      const ack = { revision, ...(ios ? { applied:true } : { released:true }) }
      // Android may release the batch before the next drawing opportunity.
      if (!ios) add('ack', ack)
      add('frame', { revision, node:7, identity:ios ? 'ObjectIdentifier(0x123)' : 123,
        width, height:48, scale:1, pxWidth:width, pxHeight:48, x:0, y:0 })
      if (ios) add('ack', ack)
      frame(generation + (revision === 1 ? '-before' : '-after'), width)
      if (revision === 1) {
        add('presented', { revision })
        add('tap', { node:7 })
      }
    }
  }
  add('removed', { children:0, detached:true })
  add('disposed', { revision:2 })
  add('receipt')
  add('closed', { status:0 })
  frame('closed', 0)
  const check = rows => {
    writeFileSync(join(folder, 'trace.jsonl'), rows.map(e => JSON.stringify(e) + '\n').join(''))
    validate(folder, { standard:true, platform })
  }
  check(events)
  return change => {
    const rows = structuredClone(events)
    change(rows)
    assert.throws(() => check(rows), { code:'ERR_ASSERTION' })
  }
}

function before(rows, type, anchor) {
  const [row] = rows.splice(rows.findIndex(e => e.type === type), 1)
  rows.splice(rows.findIndex(e => e.type === anchor), 0, row)
}

test('one native host owns both generations until terminal disposal', t => {
  const reject = recording(t)
  reject(rows => { for (const e of rows) delete e.host })
  reject(rows => { rows.at(-1).generation = 1 })
  reject(rows => { rows.at(-4).generation = 1 })
  reject(rows => { rows.push({ ...rows[0] }) })
  reject(rows => before(rows, 'disposed', 'loaded'))
  reject(rows => before(rows, 'removed', 'tap'))
  reject(rows => rows.splice(-1, 0, { ...rows.find(e => e.type === 'tap'), generation:3 }))
  // Keep the generations and teardown events in their original order.
  // Activity between removal and disposal must still invalidate the trace.
  reject(rows => {
    const [removed] = rows.splice(rows.findIndex(e => e.type === 'removed'), 1)
    rows.splice(rows.findIndex(e => e.type === 'tap' && e.generation === 2), 0, removed)
  })
})

test('first presentation belongs to the loaded generation before its tap', t => {
  const reject = recording(t, 'ios')
  reject(rows => rows.splice(rows.findIndex(e => e.type === 'presented'), 1))
  reject(rows => { rows.find(e => e.type === 'presented').revision = 2 })
  reject(rows => before(rows, 'tap', 'presented'))
  reject(rows => before(rows, 'presented', 'frame'))
  reject(rows => before(rows, 'mount', 'loaded'))
  reject(rows => before(rows, 'width-read', 'loaded'))
  reject(rows => {
    const [row] = rows.splice(rows.findIndex(e => e.type === 'ack' && e.revision === 2), 1)
    rows.splice(rows.findIndex(e => e.generation === 2) + 1, 0, row)
  })
})

test('native acknowledgments cannot precede the corresponding change', t => {
  const reject = recording(t)
  reject(rows => before(rows, 'ack', 'width-read'))
  reject(rows => {
    const [ack] = rows.splice(rows.findIndex(e => e.type === 'ack' && e.revision === 2), 1)
    rows.splice(rows.findIndex(e => e.type === 'tap') + 1, 0, ack)
  })
  reject(rows => { rows.find(e => e.type === 'ack').released = 1 })
})

test('native logical size and scale agree with each photographed rectangle', t => {
  const reject = recording(t)
  for (const field of ['width', 'height']) {
    reject(rows => { rows.find(e => e.type === 'frame')[field] = 1 })
    reject(rows => { delete rows.find(e => e.type === 'frame')[field] })
  }
  reject(rows => { rows.find(e => e.type === 'frame').scale = '1' })
  reject(rows => { rows.find(e => e.type === 'frame').pxWidth = '300' })
})
