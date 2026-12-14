// Runs only in the benchmark's inspection pass, outside the measured interval.
// Leave the page, its styles and its font set untouched. A detached mask alone
// cannot establish that the laid-out text had the same shaping context.
(() => {
  const out = []
  let budget = 8 * 1024 * 1024, incomplete = false
  function language(el) {
    for (let node = el; node; node = node.parentElement) {
      const lang = node.getAttributeNS('http://www.w3.org/XML/1998/namespace', 'lang') ?? node.getAttribute('lang')
      if (lang === null) continue
      // Empty and malformed declarations both stop inheritance.
      try { return Intl.getCanonicalLocales(lang)[0] ?? 'und' } catch { return 'und' }
    }
    return 'und'
  }

  function exclusion(node, style, range, fragments) {
    if (fragments !== 1) return 'fragments'
    if (style.writingMode !== 'horizontal-tb') return 'vertical'
    if (style.textTransform !== 'none') return 'case'
    if (parseFloat(style.letterSpacing) || parseFloat(style.wordSpacing)) return 'spacing'
    if (style.fontVariantCaps !== 'normal' || style.fontFeatureSettings !== 'normal' ||
        style.fontVariationSettings !== 'normal') return 'features'
    if (/[\t\n\f\r]| {2}/.test(range.toString())) return 'whitespace'
    for (let el = node.parentElement; el; el = el.parentElement) {
      const s = node.ownerDocument.defaultView.getComputedStyle(el)
      if (s.transform !== 'none' || s.scale && s.scale !== 'none' || s.rotate && s.rotate !== 'none' ||
          s.zoom && s.zoom !== 'normal' && Number(s.zoom) !== 1) return 'transform'
    }
    return null
  }

  function walk(doc, offsetX, offsetY, clip) {
    const computedStyleMap = doc.defaultView.Element.prototype.computedStyleMap
    const iter = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT)
    let node
    while ((node = iter.nextNode())) {
      const el = node.parentElement
      const raw = node.data.replace(/^[\t\n\f\r ]+|[\t\n\f\r ]+$/g, '')
      if (!raw.trim() || !el) continue
      const s = doc.defaultView.getComputedStyle(el)
      if (s.visibility !== 'visible' || s.display === 'none' || Number(s.opacity) === 0) continue
      const range = doc.createRange()
      const start = node.data.indexOf(raw)
      range.setStart(node, start)
      range.setEnd(node, start + raw.length)
      const rects = Array.from(range.getClientRects())
      if (!rects.some(r => r.width > 0 && r.height > 0 && r.right + offsetX > clip.left &&
          r.bottom + offsetY > clip.top && r.left + offsetX < clip.right && r.top + offsetY < clip.bottom)) continue
      const text = raw.replace(/[\t\n\f\r ]+/g, ' ')
      const lang = language(el)
      const dom = { language: lang, direction: s.direction, text: range.toString(),
        width: range.getBoundingClientRect().width, fragments: rects.length,
        exclusion: exclusion(node, s, range, rects.length) }
      // Bind the language before acquiring the context. A resize resets all
      // context state including lang; apply it again before assigning font.
      const canvas = doc.createElement('canvas')
      canvas.lang = lang
      const ctx = canvas.getContext('2d', {willReadFrequently: true})
      // Detached canvases do not inherit the WebView's layout scale. Measure,
      // draw and replay one physical font, then report CSS advances to Range.
      const rasterScale = doc.defaultView.devicePixelRatio
      // CSS text can serialize 10pt and 13.3333px identically. Scaling that
      // rounded value can select a different physical glyph size.
      let cssSize
      if (computedStyleMap) {
        const size = computedStyleMap.call(el).get('font-size')
        if (size?.unit !== 'px' || !Number.isFinite(size.value)) { incomplete = true; continue }
        cssSize = size.value
      } else {
        cssSize = parseFloat(s.fontSize)
      }
      const fontSize = cssSize * rasterScale
      if (!(fontSize > 0 && Number.isFinite(fontSize))) { incomplete = true; continue }
      const font = s.fontStyle + ' ' + s.fontWeight + ' ' + fontSize + 'px ' + s.fontFamily
      function configure() {
        if ('lang' in ctx) ctx.lang = lang
        ctx.direction = s.direction
        ctx.textAlign = 'left'
        ctx.font = font
        if ('fontKerning' in ctx) ctx.fontKerning = s.fontKerning
        return 'lang' in ctx ? ctx.lang : canvas.lang
      }
      const measureLanguage = configure()
      const advance = ctx.measureText(text).width
      const w = Math.ceil(advance + 2 * fontSize + 4), h = Math.ceil(4 * fontSize + 4), y = Math.ceil(2 * fontSize)
      if (w > 4096 || h > 512 || !w || !h || budget < w * h) { incomplete = true; continue }
      budget -= w * h
      canvas.width = w
      canvas.height = h
      const canvasLanguage = configure()
      ctx.fillText(text, 2, y)
      out.push({text, dom, language: lang, measureLanguage, canvasLanguage, kerning: ctx.fontKerning || 'auto',
        fontFamily: s.fontFamily, fontWeight: Number(s.fontWeight) || 400,
        fontSize: cssSize, rasterScale, rasterSize: fontSize, rasterAdvance: advance,
        italic: /^(italic|oblique)/.test(s.fontStyle), direction: ctx.direction, advance: advance / rasterScale,
        faceAvailable: doc.fonts.check(font, text), w, h, y, mask: canvas.toDataURL('image/png').split(',')[1]})
    }
    for (const frame of doc.querySelectorAll('iframe')) {
      const r = frame.getBoundingClientRect()
      const x = offsetX + r.left + frame.clientLeft, y = offsetY + r.top + frame.clientTop
      const child = {left: Math.max(clip.left, x), top: Math.max(clip.top, y),
        right: Math.min(clip.right, x + frame.clientWidth), bottom: Math.min(clip.bottom, y + frame.clientHeight)}
      if (child.right <= child.left || child.bottom <= child.top) continue
      if (frame.contentDocument?.body) walk(frame.contentDocument, x, y, child)
      else incomplete = true
    }
  }
  walk(document, 0, 0, {left: 0, top: 0, right: innerWidth, bottom: innerHeight})
  return {out, incomplete}
})()
