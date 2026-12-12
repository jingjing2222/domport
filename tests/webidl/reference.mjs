import { chromium, webkit } from 'playwright'
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
const source = readFileSync(new URL('control-cases.js',import.meta.url),'utf8')
const fixture = createHash('sha256').update(source).digest('hex')
for (const engine of [chromium, webkit]) {
  const browser = await engine.launch()
  try {
    const page = await browser.newPage()
    await page.setContent('<!doctype html><html><head></head><body></body></html>')
    const results = await page.evaluate(source)
    console.log(JSON.stringify({engine:engine.name(),version:browser.version(),fixture,results}))
  } finally {await browser.close()}
}
