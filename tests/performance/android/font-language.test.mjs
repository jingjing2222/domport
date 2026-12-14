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

test('WebView measures and draws the same physical font at fractional display scale',async()=>{
  const browser=await chromium.launch()
  try {
    for(const scale of [2.625,2.8125]){
      const page=await browser.newPage({deviceScaleFactor:scale,viewport:{width:384,height:751}})
      await page.setContent(`<!doctype html><html lang="en"><body style="font:700 22px system-ui,sans-serif">
        <p>React DOM</p>
        <iframe srcdoc="<p lang='en' style='font:400 18.72px sans-serif'>Count 0</p>"></iframe>`)
      const expected=await page.evaluate(async()=>{
        const expected=[]
        for(const doc of [document,document.querySelector('iframe').contentDocument]){
          await doc.fonts.ready
          const p=doc.querySelector('p'),s=doc.defaultView.getComputedStyle(p)
          const c=doc.createElement('canvas')
          c.lang='en'
          const ctx=c.getContext('2d',{willReadFrequently:true})
          // Use the authored fixture sizes, independently of CSS serialization.
          const size=Math.fround(doc === document ? 22 : 18.72)*doc.defaultView.devicePixelRatio
          const css=[s.fontStyle,s.fontWeight,size+'px',s.fontFamily].join(' ')
          const apply=()=>{
            ctx.lang='en'
            ctx.direction=s.direction
            ctx.textAlign='left'
            ctx.font=css
            ctx.fontKerning=s.fontKerning
          }
          apply()
          const width=ctx.measureText(p.textContent).width
          c.width=Math.ceil(width+2*size+4)
          c.height=Math.ceil(4*size+4)
          apply()
          ctx.fillText(p.textContent,2,Math.ceil(2*size))
          const range=doc.createRange()
          range.selectNodeContents(p)
          expected.push({size,width,range:range.getBoundingClientRect().width,
            text:p.textContent,mask:c.toDataURL('image/png').split(',')[1]})
        }
        return expected
      })
      const {out,incomplete}=await page.evaluate(observe)
      assert.equal(incomplete,false)
      assert.equal(out.length,2)
      for(const [i,r] of out.entries()){
        const e=expected[i]
        assert.equal(r.text,e.text)
        assert.equal(r.dom.width,e.range)
        assert.equal(r.rasterScale,scale)
        assert.equal(r.rasterSize,e.size)
        assert.equal(r.rasterAdvance,e.width)
        assert.equal(r.fontSize,e.size/scale)
        assert.equal(r.advance,e.width/scale)
        assert.equal(r.mask===e.mask,true,'Raster disagrees with an independent physical canvas')
      }
      await page.close()
    }
  } finally { await browser.close() }
})

test('WebView distinguishes fractional button sizes that have identical CSS text', async () => {
  const browser = await chromium.launch()
  try {
    for (const scale of [2.625, 2.8125]) {
      const page = await browser.newPage({deviceScaleFactor: scale, viewport: {width: 900, height: 900}})
      const labels = ['Search walks', 'Send note', 'Take one step', 'Read notebook', 'Read notes']
      const sizes = ['10pt', '13.3333px', '13.333333px']
      // Desktop Chromium lays out in CSS pixels. Zoom these controls so an
      // independent Range measures the physical size used by the WebView.
      const buttons = sizes.map(size => '<div>' + labels.map(text =>
        '<button style="font-size:' + size + '">' + text + '</button>').join('') + '</div>')
      await page.setContent('<!doctype html><html lang="en-US"><style>button{zoom:' + scale +
        ';white-space:pre}</style>' + buttons.join(''))
      const original = await page.evaluate(async () => {
        await document.fonts.ready
        return [...document.querySelectorAll('button')].map(button => {
          const range = document.createRange()
          range.selectNodeContents(button)
          return {size: getComputedStyle(button).fontSize, width: range.getBoundingClientRect().width}
        })
      })
      assert.deepEqual([...new Set(original.map(v => v.size))], ['13.3333px'])
      const {out, incomplete} = await page.evaluate(observe)
      assert.equal(incomplete, false)
      assert.equal(out.length, labels.length * sizes.length)
      for (const [i, row] of out.entries()) {
        const size = Math.fround(sizes[Math.floor(i / labels.length)] === '13.3333px' ? 13.3333 : 40 / 3)
        assert.equal(row.text, labels[i % labels.length])
        assert.equal(row.fontSize, size)
        assert.equal(row.rasterSize, size * scale)
        assert.equal(row.dom.width, original[i].width)
        assert.equal(row.dom.exclusion, 'transform')
        assert.ok(Math.abs(row.advance - original[i].width / scale) <= 1 / 64, row.text)
      }
      await page.close()
    }
  } finally { await browser.close() }
})

test('WebView retains fractional CSS pixels when typed styles are unavailable', async () => {
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage({deviceScaleFactor: 2.625})
    await page.setContent('<!doctype html><html lang="en"><p style="font:18.72px sans-serif">Count 0</p>')
    await page.evaluate(() => { Object.defineProperty(Element.prototype, 'computedStyleMap', {value: undefined}) })
    const {out, incomplete} = await page.evaluate(observe)
    assert.equal(incomplete, false)
    assert.equal(out.length, 1)
    assert.equal(out[0].fontSize, 18.72)
    assert.equal(out[0].rasterSize, 18.72 * 2.625)
  } finally { await browser.close() }
})

test('WebView uses the document style API and rejects invalid typed font sizes', async () => {
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage()
    await page.setContent('<!doctype html><html lang="en"><p style="font-size:22px">Ridge</p>')
    await page.evaluate(() => {
      document.querySelector('p').computedStyleMap = () => new Map([['font-size', {unit:'px',value:17}]])
    })
    const actual = await page.evaluate(observe)
    assert.equal(actual.incomplete, false)
    assert.deepEqual(actual.out.map(row => row.fontSize), [22])
    for (const size of [{unit:'em',value:22}, {unit:'px',value:NaN}, {unit:'px',value:0}]) {
      await page.evaluate(value => {
        Element.prototype.computedStyleMap = () => new Map([['font-size', value]])
      }, size)
      const result = await page.evaluate(observe)
      assert.equal(result.incomplete, true)
      assert.deepEqual(result.out, [])
    }
  } finally { await browser.close() }
})
