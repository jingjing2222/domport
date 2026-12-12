import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { build, names, server, typedValue } from '../../examples/frameworks/build.mjs'
import { withReferenceBrowsers, withHttpServer } from '../harness/services.mjs'
import { checkReport, checkRequests, normalized } from './checks.mjs'

export function save(path, value) { writeFileSync(path, JSON.stringify(value, null, 2) + '\n') }
export async function references(out, browsers = withReferenceBrowsers) {
  mkdirSync(out)
  const fixtures = await build(join(out,'assets'))
  const trace = []
  let release = Promise.resolve()
  const route = server(fixtures, row => trace.push(row), () => release)
  const observations = await withHttpServer(route, base => browsers(async (browser, engine) => {
    const entries = {}
    for (const name of names) {
      const page = await browser.newPage({ viewport:{ width:390, height:844 }, deviceScaleFactor:2 })
      const errors = []
      page.on('pageerror', error => errors.push(String(error)))
      page.on('console', msg => { if (msg.type() === 'error' && !msg.text().includes('404')) errors.push(msg.text()) })
      const start = trace.length
      const gate = Promise.withResolvers()
      release = gate.promise
      const prefix = join(out, engine + '-' + name)
      try {
        page.setDefaultTimeout(15000)
        await page.goto(base + name + '/', { waitUntil:'commit' })
        if (name.endsWith('-hydrate')) {
          const field = page.locator('#note')
          await field.fill(typedValue)
          assert.equal(await field.inputValue(), typedValue)
          assert.equal(await page.evaluate(() => document.activeElement === document.getElementById('note')), true)
          // A still-pending module can keep document.fonts.ready pending
          // in WebKit. Capture pre-hydration DOM and input facts directly.
          save(prefix + '-server.json', await page.evaluate(() => ({
            html:document.getElementById('root').outerHTML,
            focused:document.activeElement.id,
            typed:document.activeElement.value,
            frame:document.getElementById('action').getBoundingClientRect().toJSON(),
          })))
        }
        gate.resolve()
        for (let index = 0; index <= 2; index++) {
          if (index) await page.locator('#action').click()
          await page.waitForFunction(index => {
            if (!globalThis.frameworkState) return false
            const report = JSON.parse(frameworkState())
            return report.frames.length > index && report.responses.length >= index
          }, index)
          await page.screenshot({path:prefix + '-' + index + '.png'})
        }
        const report = await page.evaluate(() => JSON.parse(frameworkState()))
        const requests = trace.slice(start)
        entries[name] = { engine, version:browser.version(), name, report, requests, errors, digest:fixtures[name].digest }
        save(prefix + '.json', entries[name])
        assert.deepEqual(errors, [])
        checkReport(name, report)
        checkRequests(fixtures[name], requests)
        console.log('PASS', engine, browser.version(), name, fixtures[name].digest)
      } catch(error) {
        console.error(engine, name, errors)
        throw error
      } finally {
        gate.resolve()
        await page.close()
      }
    }
    return entries
  }))
  for (const name of names) assert.deepEqual(normalized(observations.chromium[name].report), normalized(observations.webkit[name].report))
  save(join(out,'references.json'), observations)
  return { fixtures, observations }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await references(process.argv[2])
