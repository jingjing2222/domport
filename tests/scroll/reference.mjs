import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { chromium, webkit } from 'playwright'

const asset = name => readFileSync(new URL('assets/' + name, import.meta.url))
const source = asset('boundaries.js')
const expected = asset('boundaries.txt').toString().trim()
const offsetSource = asset('offsets.js')
const results = []
for (const engine of [chromium, webkit]) {
  const browser = await engine.launch({ headless: true })
  try {
    const page = await browser.newPage({ hasTouch: true, isMobile: true, viewport: { width: 320, height: 480 } })
    await page.setContent('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><body></body>')
    await page.addScriptTag({ content: source.toString() })
    await page.touchscreen.tap(18, 19)
    await page.waitForFunction(() => boundaryTrace.includes('leave:html:-'), undefined, { timeout: 5000 })
    const trace = await page.evaluate(() => boundaryTrace.join('|'))
    assert.equal(trace, expected, engine.name())
    await page.goto('about:blank')
    await page.setContent('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><body></body>')
    await page.addScriptTag({ content: offsetSource.toString() })
    for (const [x, y] of [[30, 39], [8, 9]]) await page.touchscreen.tap(x, y)
    const offsets = await page.evaluate(() => globalThis.offsets)
    assert.deepEqual(offsets, [[true, 5, 7], [true, -6, -3]], engine.name())
    results.push({ engine: engine.name(), version: browser.version(), trace, offsets })
  } finally {
    await browser.close()
  }
}
console.log(JSON.stringify({ source: createHash('sha256').update(source).digest('hex'),
  offsets: createHash('sha256').update(offsetSource).digest('hex'), results }))
