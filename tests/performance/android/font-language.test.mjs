import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { chromium, webkit } from 'playwright'
import { captureFrame } from '../web/visual.mjs'

const observe = readFileSync(new URL('./observe-fonts.js', import.meta.url), 'utf8')

test('WebView font observation preserves language, direct range geometry and both canvas states', async () => {
  for (const browser of [chromium, webkit]) {
    const instance = await browser.launch()
    try {
      const page = await instance.newPage({locale: 'ko-KR', viewport: {width: 450, height: 980}})
      await page.setContent(`<!doctype html><html lang="ko"><style>body{font:16px sans-serif}</style>
        <p id="marker"><span>Ridge</span></p>
        <p lang="EN-us">Ridge</p><p lang="">Clear skies • 맑음</p>
        <p lang="ko-u">Stop</p><p><b lang="en"><i>Nested</i></b></p>
        <p dir="rtl" lang="he">שלום</p>
        <p lang="ko"><span lang="">Reset</span></p>
        <p>Ridge</p><p hidden>hidden</p>
        <p style="width:46px">one two three</p>
        <p style="letter-spacing:1px">Spaced</p>
        <div style="transform:scale(.9)"><span>Scaled</span></div>
        <p>Extra   spaces</p>
        <iframe srcdoc="<p>Child</p><p lang='en'>Frame</p>"></iframe>
        <iframe style="position:absolute;top:1100px" srcdoc="<p>Outside</p>"></iframe>`)
      await page.evaluate(() => document.fonts.ready.then(() => true))
      const before = await page.content()
      const originalWidth = selector => page.evaluate(selector => {
        const range = document.createRange()
        range.selectNodeContents(document.querySelector(selector).firstChild)
        return range.getBoundingClientRect().width
      }, selector)
      const invalidWidth = await originalWidth('[lang="ko-u"]')
      const spacedWidth = await originalWidth('[style*="letter-spacing"]')
      // Record what the real context consumed, independently of the receipt.
      // Only this isolated fixture wraps the prototypes.
      await page.evaluate(() => {
        globalThis.operations = []
        globalThis.changes = []
        for (const w of [window, ...framesList()]) {
          const observer = new MutationObserver(changes => globalThis.changes.push(changes.length))
          observer.observe(w.document, {childList: true, attributes: true, subtree: true, characterData: true})
          const proto = w.CanvasRenderingContext2D.prototype
          for (const name of ['measureText', 'fillText']) {
            const original = proto[name]
            proto[name] = function (text, ...args) {
              globalThis.operations.push({name, text, language: this.lang, element: this.canvas.lang,
                direction: this.direction, font: this.font, connected: this.canvas.isConnected})
              return original.call(this, text, ...args)
            }
          }
        }
        function framesList() { return Array.from(document.querySelectorAll('iframe'), el => el.contentWindow) }
      })
      const {out, incomplete} = await page.evaluate(observe)
      assert.equal(incomplete, false)
      const {operations, changes} = await page.evaluate(() => ({operations, changes}))
      assert.deepEqual(changes, [])
      assert.equal(await page.content(), before)
      const expected = [
        ['Ridge','ko'], ['Ridge','en-US'], ['Clear skies • 맑음','und'], ['Stop','und'], ['Nested','en'],
        ['שלום','he'], ['Reset','und'], ['Ridge','ko'], ['one two three','ko'], ['Spaced','ko'],
        ['Scaled','ko'], ['Extra spaces','ko'], ['Child','und'], ['Frame','en'],
      ]
      assert.deepEqual(out.map(r => [r.text, r.language]), expected)
      assert.equal(operations.length, out.length * 2)
      for (const [i,run] of out.entries()) {
        const [text, language] = expected[i]
        const direction = text === 'שלום' ? 'rtl' : 'ltr'
        const pair = operations.slice(2*i, 2*i+2)
        assert.deepEqual(pair.map(v => v.name), ['measureText', 'fillText'])
        assert.equal(pair[0].font, pair[1].font)
        for (const op of pair) {
          assert.equal(op.connected, false)
          assert.equal(op.language, language)
          assert.equal(op.element, language)
          assert.equal(op.text, text)
          assert.equal(op.direction, direction)
        }
        assert.equal(run.direction, direction)
        assert.equal(run.dom.direction, direction)
        assert.equal(run.dom.language, language)
        assert.equal(run.measureLanguage, language)
        assert.equal(run.canvasLanguage, language)
        assert.equal(run.faceAvailable, true)
        assert.match(run.mask, /^iVBOR/)
        const reason = {'one two three':'fragments', Spaced:'spacing', Scaled:'transform',
          'Extra spaces':run.dom.fragments > 1 ? 'fragments' : 'whitespace'}[text]
        assert.equal(run.dom.exclusion, reason ?? null, browser.name() + ' range for ' + text)
        if (text === 'Spaced') assert.equal(run.dom.width, spacedWidth)
        if (text === 'Extra spaces') assert.equal(run.dom.text, 'Extra   spaces')
        if (!reason) {
          assert.equal(run.dom.fragments, 1)
          assert.equal(run.dom.text, text)
          // Blink and WebKit may use a valid prefix of the malformed tag.
          // Preserve the divergence for the verifier instead of copying the
          // detached measurement into the layout evidence.
          if (text === 'Stop') assert.equal(run.dom.width, invalidWidth)
          else assert(Math.abs(run.dom.width - run.advance) <= 1/64, browser.name() + ' width for ' + text)
        }
      }
      const reference = await page.evaluate(captureFrame, {marker: '#marker', inventory: true})
      const languages = rows => rows.filter(r => r.kind === 'text' && r.text === 'Ridge').map(r => r.language)
      assert.deepEqual(languages(reference.content), ['ko','en-US','ko'])
      assert.deepEqual(languages(reference.items), ['ko','en-US','ko'])
      assert.equal(reference.items.find(r => r.text === 'Reset').language, 'und')
      assert.equal(reference.items.find(r => r.text === 'Child').language, 'und')
    } finally {
      await instance.close()
    }
  }
})
