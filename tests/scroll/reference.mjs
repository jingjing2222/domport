import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { chromium, webkit } from 'playwright'

const asset = name => readFileSync(new URL('assets/' + name, import.meta.url))
const source = asset('boundaries.js')
const expected = asset('boundaries.txt').toString().trim()
const offsetSource = asset('offsets.js')
const radioSource = asset('radios.js')
const detachedSource = asset('detached.js')
const disabledSource = asset('disabled.js')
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
    await page.goto('about:blank')
    await page.setContent('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><body></body>')
    await page.addScriptTag({ content: radioSource.toString() })
    const selections = []
    for (let attempt = 0; attempt < 2; attempt++) {
      await page.touchscreen.tap(18, 19)
      await page.waitForFunction(n => duringClick.length === n, attempt + 1, { timeout: 5000 })
      selections.push(await page.evaluate(() => [duringClick.at(-1), choices()]))
    }
    assert.deepEqual(selections, [
      [[true, false, true], [false, true, true]],
      [[true, false, true], [true, false, true]]
    ], engine.name())
    await page.goto('about:blank')
    await page.setContent('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><body></body>')
    await page.addScriptTag({ content: detachedSource.toString() })
    const detached = await page.evaluate(() =>
      ['section', 'fragment', 'input'].map(root => detachedRollback(root)))
    assert.deepEqual(detached, Array(3).fill('true,false,true|false,true,true|true,false,true'), engine.name())
    // Engines differ when a listener takes the old peer out of the group.
    // Record those cases separately. The VM asserts HTML's cancellation rules.
    const regrouped = await page.evaluate(() => Object.fromEntries(
      ['name', 'tree', 'target', 'form', 'type'].map(edit => [edit, detachedRollback('section', edit)])))
    await page.goto('about:blank')
    await page.setContent('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><body></body>')
    await page.addScriptTag({ content: disabledSource.toString() })
    const states = await page.evaluate(() => {
      const values = []
      function run() {
        control.focus()
        control.click()
        values.push([document.activeElement === control, take()])
      }
      second.append(control)
      run()
      first.append(control)
      run()
      control.blur()
      control.disabled = true
      run()
      control.disabled = fieldset.disabled = false
      second.append(control)
      run()
      return values
    })
    assert.deepEqual(states, [
      [false, 'false/false/true/'],
      [true, 'true/false/false/click:true:false|input:true:true|change:true:true'],
      [false, 'true/true/true/'],
      [true, 'false/false/false/click:false:false|input:false:true|change:false:true']
    ], engine.name())
    results.push({ engine: engine.name(), version: browser.version(), trace, offsets, selections, detached, regrouped, states })
  } finally {
    await browser.close()
  }
}
console.log(JSON.stringify({ source: createHash('sha256').update(source).digest('hex'),
  offsets: createHash('sha256').update(offsetSource).digest('hex'),
  radios: createHash('sha256').update(radioSource).digest('hex'),
  detached: createHash('sha256').update(detachedSource).digest('hex'),
  disabled: createHash('sha256').update(disabledSource).digest('hex'), results }))
