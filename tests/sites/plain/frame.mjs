import assert from 'node:assert/strict'
import { inflateSync } from 'node:zlib'

// Count pixels in actual screenshots. A DOM measurement alone cannot distinguish
// a painted marker from a still-blank surface. Fixtures use opaque sRGB fills.
export function colorCount(image, color, tolerance = 3) {
  assert.equal(image.readUInt32BE(), 0x89504e47)
  const width = image.readUInt32BE(16)
  const height = image.readUInt32BE(20)
  assert.ok(width * height < 20_000_000)
  assert.equal(image[24], 8)
  assert.equal(image[28], 0)
  const channels = { 2: 3, 6: 4 }[image[25]]
  assert.ok(channels, 'Expected a non-interlaced RGB(A) screenshot')
  const data = []
  for (let offset = 8; offset < image.length;) {
    const length = image.readUInt32BE(offset)
    const type = image.toString('ascii', offset + 4, offset + 8)
    if (type === 'IDAT') data.push(image.subarray(offset + 8, offset + 8 + length))
    offset += length + 12
  }
  const stride = width * channels
  const bytes = inflateSync(Buffer.concat(data), { maxOutputLength: height * (stride + 1) })
  assert.equal(bytes.length, height * (stride + 1))
  let count = 0
  for (let y = 0; y < height; y++) {
    const row = y * (stride + 1)
    const filter = bytes[row]
    assert.ok(filter <= 4)
    for (let x = 0; x < stride; x++) {
      const i = row + x + 1
      const a = x >= channels ? bytes[i - channels] : 0
      const b = y ? bytes[i - stride - 1] : 0
      const c = y && x >= channels ? bytes[i - stride - 1 - channels] : 0
      if (filter === 1) bytes[i] += a
      if (filter === 2) bytes[i] += b
      if (filter === 3) bytes[i] += (a + b) >> 1
      if (filter === 4) {
        const p = a + b - c
        const da = Math.abs(p - a), db = Math.abs(p - b), dc = Math.abs(p - c)
        bytes[i] += da <= db && da <= dc ? a : db <= dc ? b : c
      }
      if (x % channels === 2 && Math.abs(bytes[i - 2] - color[0]) <= tolerance &&
          Math.abs(bytes[i - 1] - color[1]) <= tolerance && Math.abs(bytes[i] - color[2]) <= tolerance) count++
    }
  }
  return count
}

export async function earlyFrame(page, rgb) {
  // The Playwright default waits for fonts.ready, which can wait for EOF in
  // WebKit. Capture the current composited scene while the server holds EOF.
  const previous = process.env.PW_TEST_SCREENSHOT_NO_FONTS_READY
  process.env.PW_TEST_SCREENSHOT_NO_FONTS_READY = '1'
  try {
    const end = performance.now() + 4000
    do {
      const frame = await page.screenshot({ timeout: 5000 })
      const pixels = colorCount(frame, rgb)
      if (pixels > 2500) return { frame, pixels }
    } while (performance.now() < end)
    throw new Error('No early visible marker in screenshot')
  } finally {
    if (previous === undefined) delete process.env.PW_TEST_SCREENSHOT_NO_FONTS_READY
    else process.env.PW_TEST_SCREENSHOT_NO_FONTS_READY = previous
  }
}
