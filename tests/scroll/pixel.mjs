import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { inflateSync } from 'node:zlib'

// Decode a row of the actual OS screenshot independently from the app's
// view hierarchy. Both pinned mobile runners emit non-interlaced RGB(A).
export function pixel(path, x, y) {
  const data = readFileSync(path)
  assert.equal(data.subarray(0, 8).toString('hex'), '89504e470d0a1a0a')
  const width = data.readUInt32BE(16)
  const height = data.readUInt32BE(20)
  assert(width <= 8192 && height <= 8192 && x >= 0 && x < width && y >= 0 && y < height)
  assert(data[24] === 8 && [2, 6].includes(data[25]) && data[28] === 0)
  const size = data[25] === 6 ? 4 : 3
  const stride = width * size + 1
  const chunks = []
  for (let at = 8; at < data.length;) {
    const length = data.readUInt32BE(at)
    if (data.toString('ascii', at + 4, at + 8) === 'IDAT') chunks.push(data.subarray(at + 8, at + 8 + length))
    at += length + 12
  }
  const raw = inflateSync(Buffer.concat(chunks), { maxOutputLength: stride * height })
  assert.equal(raw.length, stride * height)
  for (let row = 0; row <= y; ++row) {
    const filter = raw[row * stride]
    assert(filter <= 4)
    for (let i = 0; filter && i < (x + 1) * size; ++i) {
      const at = row * stride + i + 1
      const a = i >= size ? raw[at - size] : 0
      const b = row ? raw[at - stride] : 0
      const c = row && i >= size ? raw[at - stride - size] : 0
      const da = Math.abs(b - c), db = Math.abs(a - c), dc = Math.abs(a + b - 2 * c)
      const paeth = da <= db && da <= dc ? a : db <= dc ? b : c
      raw[at] += filter === 1 ? a : filter === 2 ? b : filter === 3 ? (a + b) >> 1 : paeth
    }
  }
  const index = y * stride + 1 + x * size
  return Array.from(raw.subarray(index, index + 3))
}

export function overflowPixels(first, originX, originY, scale) {
  const sample = (x, y) => pixel(first, Math.round(originX + x * scale), Math.round(originY + y * scale))
  const nested = sample(85, 170)
  const card = sample(120, 264)
  const below = sample(120, 300)
  assert.deepEqual(nested, [244, 162, 97], 'The visible child was hidden with its parent')
  assert.deepEqual(card, [21, 85, 207], 'Horizontal overflow was clipped')
  assert.deepEqual(below, [200, 228, 231], 'The transformed card covered the lower strip')
  const panel = [[85, 470], [94, 470], [6, 470], [16, 456], [16, 485]].map(([x, y]) => sample(x, y))
  assert.deepEqual(panel[0], [244, 162, 97], 'Inset viewport clipped its last ten pixels')
  for (const border of panel.slice(1)) assert.deepEqual(border, [41, 94, 115], 'Content covered the border')
  return { nested, card, below, panel }
}

export function stickyPixels(first, final, x, y) {
  const colors = [first, final].map(file => pixel(file, Math.round(x), Math.round(y)))
  for (const color of colors) assert.deepEqual(color, [32, 49, 89], 'Pinned view is obscured')
  return colors
}
