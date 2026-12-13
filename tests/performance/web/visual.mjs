import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'

export const digest = raw => createHash('sha256').update(raw).digest('hex')

export const canonical = value => JSON.stringify(value, (_, item) =>
  item === null || typeof item !== 'object' || Array.isArray(item) ? item :
    Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])))

const ridge = 'a[href="paths/ridge.html"]'
const framework = { body: '#action', tap: '#action', response: '#hint', text: 'Step 1' }
const mpa = { body: 'h1', tap: ridge, response: '#detail', text: 'Follow the fence.' }
const roles = {
  'react-tooltip': framework, 'vue-hydration': framework, 'plain-mpa': mpa,
  streaming: { ...mpa, body: '#early' },
  wordpress: { body: '#field-notes', tap: '#take-step', response: '#steps', text: '1' },
}

// Inspection only on the reference engine. No probe, style or script is added
// to a measured response. Include visible siblings, nested frame content and
// individual text lines so a native control cannot benchmark an isolated tap.
export function captureFrame({ marker, control, inventory = false }) {
  const items = []
  const target = document.querySelector(marker)
  const color = css => {
    if (css === 'transparent') return '#00000000'
    const channels = css.match(/[\d.]+/g)?.map(Number)
    if (!/^rgba?\(/.test(css) || ![3, 4].includes(channels?.length)) throw Error('Unsupported reference colour')
    const [r, g, b, alpha = 1] = channels
    return '#' + [r, g, b, 255 * alpha].map(c => Math.round(c).toString(16).padStart(2, '0')).join('')
  }
  const round = n => Math.round(n * 1000) / 1000
  const rect = (r, x = 0, y = 0) => [round(r.x + x), round(r.y + y), round(r.width), round(r.height)]
  const visible = ([x, y, w, h]) => w > 0 && h > 0 && x < innerWidth && y < innerHeight && x + w > 0 && y + h > 0
  // An unmeasured web calibration records both the complete, laid-out
  // document and the visible projection. The two engines can wrap a label
  // differently and therefore put a later item below different folds.
  const collect = r => inventory ? r[2] > 0 && r[3] > 0 : visible(r)
  function language(el) {
    for (let node = el; node; node = node.parentElement) {
      const lang = node.getAttributeNS('http://www.w3.org/XML/1998/namespace', 'lang') ?? node.getAttribute('lang')
      if (lang === null) continue
      // Empty and malformed declarations both stop inheritance.
      try { return Intl.getCanonicalLocales(lang)[0] ?? 'und' } catch { return 'und' }
    }
    return 'und'
  }
  function visual(el, x = 0, y = 0) {
    const cs = el.ownerDocument.defaultView.getComputedStyle(el)
    const borders = ['Top','Right','Bottom','Left'].map(edge => ({
      width: parseFloat(cs['border' + edge + 'Width']), color: color(cs['border' + edge + 'Color']),
      style: cs['border' + edge + 'Style'],
    }))
    return { tag: el.localName, id: el.id, rect: rect(el.getBoundingClientRect(), x, y),
      color: color(cs.color), background: color(cs.backgroundColor), borders, radius: parseFloat(cs.borderTopLeftRadius) || 0,
      language: language(el), fontFamily: cs.fontFamily, fontSize: parseFloat(cs.fontSize), fontWeight: Number(cs.fontWeight) || 400,
      lineHeight: parseFloat(cs.lineHeight) || null, italic: cs.fontStyle === 'italic', align: cs.textAlign,
      direction: cs.direction, underline: cs.textDecorationLine.includes('underline'), opacity: Number(cs.opacity) }
  }
  function lineNodes(text, parent, x, y) {
    const range = text.ownerDocument.createRange()
    let previous
    for (let i = 0; i < text.length;) {
      const next = i + (text.data.codePointAt(i) > 65535 ? 2 : 1)
      range.setStart(text, i)
      range.setEnd(text, next)
      const r = rect(range.getBoundingClientRect(), x, y)
      const part = text.data.slice(i, next)
      if (collect(r)) {
        if (previous && previous.rect[1] === r[1] && visible(previous.rect) === visible(r)) {
          const left = Math.min(previous.rect[0], r[0])
          previous.rect[2] = round(Math.max(previous.rect[0] + previous.rect[2], r[0] + r[2]) - left)
          previous.rect[0] = left
          previous.text += part
        } else {
          previous = { ...parent, kind: 'text', text: part, rect: r }
          items.push(previous)
        }
      }
      i = next
    }
  }
  function visit(el, x, y, frameDepth) {
    const cs = el.ownerDocument.defaultView.getComputedStyle(el)
    if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) return
    const item = { ...visual(el, x, y), frameDepth, owner: frameDepth === 0 && target.contains(el) }
    const [ex, ey, ew] = item.rect
    if (collect(item.rect)) {
      items.push({ ...item, kind: 'box', ...(el === target ? { ownerRoot: true } : {}) })
      if (el.localName === 'img') items.push({ ...item, kind: 'image', source: el.currentSrc || el.src })
      if (el.localName === 'iframe' && el.contentDocument?.documentElement) {
        visit(el.contentDocument.documentElement, ex + el.clientLeft, ey + el.clientTop, frameDepth + 1)
      }
      if (el.localName === 'li' && cs.listStyleType === 'decimal') {
        const index = Array.from(el.parentElement.children).indexOf(el)
        const label = (index + 1) + '. '
        const marker = el.ownerDocument.defaultView.getComputedStyle(el, '::marker')
        const surface = el.ownerDocument.createElement('canvas')
        surface.lang = item.language
        const canvas = surface.getContext('2d')
        if ('lang' in canvas) canvas.lang = item.language
        canvas.font = marker.font || cs.font
        const width = Math.min(ew, canvas.measureText(label).width)
        items.push({ ...item, kind: 'text', marker: true, owner: false, align: 'right', text: label,
          fontFamily: marker.fontFamily, color: color(marker.color),
          rect: [round(ex - width), ey, round(width), item.rect[3]] })
      }
    }
    for (const child of el.childNodes) {
      if (child.nodeType === 1) visit(child, x, y, frameDepth)
      else if (child.nodeType === 3 && child.data.trim() && collect(item.rect)) lineNodes(child, item, x, y)
    }
  }
  function read(selector) {
    const el = document.querySelector(selector)
    const info = visual(el)
    const text = el.innerText.trim().replace(/\s+/g, ' ')
    if (!visible(info.rect)) throw Error('Reference marker outside viewport ' + selector)
    return { ...info, selector, text }
  }
  visit(document.documentElement, 0, 0, 0)
  const projection = inventory ? {
    content: items.map(({ kind, tag, id, rect, text, language, source, frameDepth, owner, ownerRoot, marker }) =>
      ({ kind, tag, id, rect, frameDepth, owner, ...(ownerRoot ? { ownerRoot } : {}),
        ...(marker ? { marker } : {}), ...(kind === 'text' ? { text, language } : kind === 'image' ? { source } : {}) })),
    items: items.filter(row => visible(row.rect)),
  } : { items }
  return { ...projection, marker: read(marker), ...(control ? { tap: read(control) } : {}),
    viewport: { width: innerWidth, height: innerHeight, scale: devicePixelRatio },
    background: color(getComputedStyle(document.body).backgroundColor) }
}

export async function describe(page, marker, control, inventory = false) {
  return page.evaluate(captureFrame, { marker, control, inventory })
}

export function captureFonts() {
  const family = name => name.trim().replace(/^['"]|['"]$/g, '')
  const loaded = new Set([...document.fonts].filter(f => f.status === 'loaded').map(f => family(f.family)))
  const sources = []
  function visit(rules) {
    for (const rule of rules) {
      if (rule.cssRules) visit(rule.cssRules)
      if (rule.type !== CSSRule.FONT_FACE_RULE) continue
      const name = family(rule.style.getPropertyValue('font-family'))
      if (!loaded.has(name)) continue
      const src = rule.style.getPropertyValue('src')
      const base = rule.parentStyleSheet.href || document.baseURI
      for (const match of src.matchAll(/url\(\s*(['"]?)(.*?)\1\s*\)/g)) {
        const url = new URL(match[2], base)
        if (url.origin === location.origin) sources.push({ family: name, url: url.href })
      }
    }
  }
  for (const sheet of document.styleSheets) visit(sheet.cssRules)
  return sources
}

export async function inspect(browser, viewport, scene, url, intercept, release, onReady, observe) {
  const role = roles[scene]
  const context = await browser.newContext({ viewport: { width: viewport.width, height: viewport.height },
    deviceScaleFactor: viewport.scale, hasTouch: true, serviceWorkers: 'block', ignoreHTTPSErrors: Boolean(release || onReady) })
  const page = await context.newPage()
  const errors = []
  try {
    page.on('pageerror', () => errors.push('page-error'))
    await context.route('**/*', async route => {
      try { await intercept(route) }
      catch (error) {
        const path = new URL(route.request().url()).pathname
        // Classify a failure without disclosing query parameters, headers or payloads.
        const kind = error.code === 'ERR_ASSERTION' ? 'response-policy' : error.name === 'Error' ? 'transport' : 'other'
        errors.push({ kind, type: route.request().resourceType(), pathSHA256: digest(path) })
        await route.abort().catch(() => {})
      }
    })
    // Document commit works before a held tail. Wait for the actual marker
    // and the required module callback independently of load or a timeout.
    await page.goto(url, { waitUntil: 'commit' })
    await page.locator(role.body).waitFor()
    let first
    if (release) {
      first = await describe(page, role.body, undefined, true)
      assert.equal(first.marker.text, 'Clear skies • 맑음')
      await observe?.(page, 'first', first)
      await release()
    }
    await page.waitForLoadState('load')
    if (role === framework) {
      await page.waitForFunction(() => globalThis.frameworkState && JSON.parse(frameworkState()).frames.length >= 1)
    }
    if (scene === 'wordpress') {
      await page.locator('#take-step:not([disabled])').waitFor()
      assert.equal(await page.locator('#steps').innerText(), '0')
      assert.ok(await page.evaluate(async () => {
        await document.fonts.ready
        return [...document.fonts].some(f => f.family.includes('Trail Sans') && f.status === 'loaded') &&
          document.querySelector('#marker').naturalWidth > 0 && document.querySelector('#weather').contentDocument
            ?.querySelector('p')?.textContent === 'Clear skies'
      }))
    }
    await page.evaluate(() => document.fonts.ready.then(() => undefined))
    const fontSources = await page.evaluate(captureFonts)
    const before = await describe(page, role.body, role.tap, true)
    assert.deepEqual(before.viewport, viewport, 'Reference CSS viewport did not match the host')
    await observe?.(page, 'before', before)
    if (!release) await onReady?.()
    const { tap } = before
    const [x, y, w, h] = tap.rect
    assert.ok(x >= 0 && y >= 0 && x + w <= viewport.width && y + h <= viewport.height, 'Tap requires scrolling')
    await page.touchscreen.tap(x + w / 2, y + h / 2)
    await page.waitForFunction(({ selector, value }) => document.querySelector(selector)?.innerText === value,
      { selector: role.response, value: role.text })
    if (role === framework) {
      await page.waitForFunction(() => JSON.parse(frameworkState()).responses.length === 1)
      const report = JSON.parse(await page.evaluate(() => frameworkState()))
      assert.deepEqual(report.responses, ['1'])
      assert.deepEqual(report.errors, [])
      assert.equal(report.hydration, scene === 'vue-hydration')
      assert.ok(report.preservedButton && report.preservedInput && report.clicks[0].trusted)
    } else if (scene === 'wordpress') {
      assert.deepEqual(await page.evaluate(() => walkLog.filter(s => s.startsWith('step:'))), ['step:1'])
    } else {
      await page.waitForURL('**/paths/ridge.html')
    }
    const after = await describe(page, role.response, undefined, true)
    await observe?.(page, 'after', after)
    assert.deepEqual(after.viewport, viewport)
    assert.deepEqual(errors, [])
    return { viewport, fontSources, body: (first ?? before).marker, tap: { ...tap, label: tap.text },
      ...(first ? { first } : {}), before, after }
  } finally { await context.close() }
}
