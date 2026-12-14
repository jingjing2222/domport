import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { chromium, webkit } from 'playwright'

const asset = name => readFileSync(new URL('assets/' + name, import.meta.url))
const source = asset('boundaries.js')
const expected = asset('boundaries.txt').toString().trim()
const captureSource = asset('capture.js')
const offsetSource = asset('offsets.js')
const radioSource = asset('radios.js')
const detachedSource = asset('detached.js')
const resetSource = asset('reset.js')
const activationSource = asset('touch-activation.js')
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
    await page.addScriptTag({ content: resetSource.toString() })
    await page.touchscreen.tap(18, 19)
    await page.waitForFunction(() => activation.length >= 3, undefined, { timeout: 5000 })
    const reset = await page.evaluate(() => [takeActivation(), resetCases()])
    assert.deepEqual(reset, [
      'click:1:1|input:0:1|change:0:1',
      'click:1:0|input:0:1|change:0:1/click:0:0/click:0:0/' +
      'click:1:0|input:0:1|change:0:1//click:1:0|input:0:1|change:0:1/' +
      'false/click:1:0/click:1:0/click:1:0'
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
    const activations = {}
    const contact = 'pointerdown|touchstart|pointerup|touchend'
    for (const [cancel, suffix] of [
      ['', 'mousemove|mousedown|blur|mouseup|click'],
      ['mousedown', 'mousemove|mousedown|mouseup|click'],
      ['pointerdown', 'click']
    ]) {
      await page.goto('about:blank')
      await page.setContent('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><body></body>')
      await page.addScriptTag({ content: activationSource.toString() })
      await page.evaluate(name => { block = name }, cancel)
      await page.locator('#submit').tap()
      await page.waitForFunction(() => trace.includes('click'), undefined, { timeout: 5000 })
      const events = await page.evaluate(() => trace.join('|'))
      assert.equal(events, contact + '|' + suffix, engine.name() + ' ' + cancel)
      activations[cancel || 'normal'] = events
    }
    const captures = {}
    for (const mode of ['detach', 'replace', 'switch', 'pending', 'during', 'release', 'got-release', 'got-transfer']) {
      await page.goto('about:blank')
      await page.setContent('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><body style="margin:0"></body>')
      await page.addScriptTag({ content: captureSource.toString() })
      const duringGot = mode.startsWith('got-')
      if (duringGot) await page.evaluate(mode => duringGain(mode), mode.slice(4))
      await page.mouse.move(18, 18)
      await page.mouse.down()
      if (mode !== 'pending') await page.mouse.move(19, 18)
      const initial = await page.evaluate(mode => {
        if (!mode.startsWith('got-')) changeCapture(mode)
        return capLog.join('|')
      }, mode)
      assert.equal(initial, duringGot ? 'got@a+|move@a' : mode === 'pending' ? '' : 'got@a+|move@a+', mode)
      await page.mouse.move(20, 18)
      await page.mouse.up()
      captures[mode] = await page.evaluate(() => capLog.join('|'))
    }
    assert.equal(captures['got-release'], 'got@a+|move@a|lost@a|move@h|up@h')
    assert.equal(captures['got-transfer'], 'got@a+|move@a|lost@a|got@b+|move@b+|up@b+|lost@b')
    assert.equal(captures.detach, 'got@a+|move@a+|lost@document|move@h|up@h')
    assert.equal(captures.replace, 'got@a+|move@a+|lost@document|got@b+|move@b+|up@b+|lost@b')
    assert.equal(captures.switch, 'got@a+|move@a+|lost@a|got@b+|move@b+|up@b+|lost@b')
    // Browsers disagree on move and lost when the pending node disappears.
    // Neither gives the disconnected target a new capture.
    assert(!captures.during.includes('got@b'))
    assert(!captures.pending.includes('got@b'))
    results.push({ engine: engine.name(), version: browser.version(), trace, activations, captures, offsets, selections, reset, detached, regrouped, states })
  } finally {
    await browser.close()
  }
}
console.log(JSON.stringify({ source: createHash('sha256').update(source).digest('hex'),
  capture: createHash('sha256').update(captureSource).digest('hex'),
  offsets: createHash('sha256').update(offsetSource).digest('hex'),
  radios: createHash('sha256').update(radioSource).digest('hex'),
  detached: createHash('sha256').update(detachedSource).digest('hex'),
  reset: createHash('sha256').update(resetSource).digest('hex'),
  activation: createHash('sha256').update(activationSource).digest('hex'),
  disabled: createHash('sha256').update(disabledSource).digest('hex'), results }))
