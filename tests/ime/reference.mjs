import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { chromium, webkit } from 'playwright'

const cases = readFileSync(new URL('./assets/selection.js', import.meta.url), 'utf8')
const expected = JSON.parse(readFileSync(new URL('./assets/selection.json', import.meta.url), 'utf8'))

export async function verifyRanges() {
  const observations = []
  for (const engine of [chromium, webkit]) {
    const browser = await engine.launch()
    try {
      const page = await browser.newPage()
      await page.addScriptTag({ content: cases })
      const result = await page.evaluate(() => {
        const el = document.createElement('input')
        const area = document.createElement('textarea')
        document.body.append(el, area)
        const replacement = rangeValues(el, area)
        const assignment = rangeAssignments(el, area)
        const directions = []
        for (const field of [el, area]) {
          for (const focus of [false, true]) {
            if (focus) field.focus()
            const values = {}
            for (const direction of [undefined, 'invalid', 'none', 'forward', 'backward']) {
              values[direction ?? 'default'] = rangeDirections(field, direction)
            }
            directions.push({ name: field.localName, focus, values })
          }
        }
        return { replacement, assignment, directions }
      })
      const evidence = { engine: engine.name(), version: browser.version(), ...result }
      observations.push(evidence)
      assert.deepEqual(result.replacement, expected.replacement, engine.name() + ' replacement')
      assert.deepEqual(result.assignment, expected.assignment, engine.name() + ' assignment')
      assert.equal(result.directions.length, 4)
      for (const { name, focus, values } of result.directions) {
        assert.deepEqual(values, expected.direction, [engine.name(), name, focus].join(' '))
      }
    } finally {
      await browser.close()
    }
  }
  return observations
}
