// This exact file runs on both mobile document threads. Every content view
// exists before the first gesture, including strips far below the viewport.
document.body.style.cssText = 'margin:0;padding:0;width:300px'
function box(parent, style, name = 'div') {
  const node = document.createElement(name)
  node.style.cssText = style
  parent.append(node)
  return node
}
const outer = box(document.body, 'width:300px;height:410px;overflow:auto;touch-action:pan-y')
const sticky = box(outer, 'width:300px;height:44px;position:sticky;top:0;background:#203159')
const locked = box(outer, 'width:300px;height:76px;touch-action:none;background:#a8dbcf')
const inner = box(outer, 'width:300px;height:120px;overflow:auto;touch-action:pan-y;background:#eaefd8;visibility:hidden;pointer-events:none')
const nested = box(inner, 'width:520px;height:490px;background:#f4a261;visibility:visible;pointer-events:auto')
nested.setAttribute('tabindex', '0')
const card = box(outer, 'position:sticky;top:0;width:96px;height:48px;transform-origin:0 0;transform:translate(60px,0) scale(1.5);background:#1555cf')
card.setAttribute('tabindex', '0')
// The final trace is a single long JSON string. Keep the diagnostic text
// inside its existing box so it cannot create a document-level scroller.
const result = box(document.body, 'width:300px;height:44px;overflow:clip', 'button')
// An empty scroll container is already at both scroll boundaries. A drag
// here must not start the underlying list. The next ordinary strip may scroll.
const shortPanel = box(outer, 'width:300px;height:80px;overflow:auto;overscroll-behavior:contain;background:#c8e4e7')
for (let i = 1; i < 64; ++i) {
  box(outer, 'width:300px;height:80px;background:' + (i % 2 === 0 ? '#c8e4e7' : '#e7f1f2'))
}
// The card extends beyond its parent's right edge. Its lower edge is
// clipped, but the horizontal overflow must accept the transformed tap.
const clip = box(outer, 'width:80px;height:48px;overflow-y:clip;overflow-x:visible')
outer.insertBefore(clip, card)
clip.append(card)
// A sibling for the UIKit paint-order probe. Initially below the last strip.
box(outer, 'width:300px;height:44px;position:sticky;top:0;background:#295e73')
// The visible area spans [10, 90) x [6, 26) within the box. Its content
// must not cover the border, even when scrolled toward the top left.
const panel = box(document.body, 'width:100px;height:36px;box-sizing:border-box;border:10px solid #295e73;border-top-width:6px;overflow-x:hidden;overflow-y:auto;background:#295e73')
box(panel, 'width:185px;height:310px;background:#f4a261')
panel.scrollLeft = 24
panel.scrollTop = 14
const edge = box(document.body, 'position:absolute;left:110px;top:454px;width:100px;height:36px;box-sizing:border-box;border:10px solid #295e73;overflow:clip;background:#295e73')
const edgeChild = box(edge, 'width:185px;height:110px;background:#f4a261')
// The viewport's Y axis points left in screen space. The second transform
// is deliberately on a different element so composition order matters.
const quarterTurn = box(document.body, 'position:absolute;left:300px;top:454px;width:36px;height:40px;transform-origin:0 0;transform:rotate(90deg)')
const rotated = box(quarterTurn, 'width:36px;height:40px;transform-origin:0 0;transform:scale(1,2);overflow:auto;touch-action:pan-y')
// The two quarter turns put the target's local X along the screen's X.
// This pan-x target permits exactly the same movement as its pan-y parent.
const turnedTarget = box(rotated, 'position:relative;left:36px;width:40px;height:36px;transform-origin:0 0;transform:rotate(90deg);touch-action:pan-x;background:#203159')
box(rotated, 'width:36px;height:454px;background:#203159')
const stats = {
  down: 0, capture: 0, moved: 0, released: 0, cancelled: 0, touchCancelled: 0,
  nestedHits: [], nestedFocus: [], edgeDown: [], edgeClicks: [],
  innerDrift: 0, panelDrift: 0, panelMax: 0, rotatedMax: 0, turnedDown: 0, shortDown: 0, afterShort: null,
  innerMax: 0, beforeOuter: null, afterScript: null, clicks: 0, focus: false,
  blockedMs: 0, stickyError: 0, finalPosition: 0, output: 0
}
// The isolated Android launch puts three release-only contacts between
// the two border controls. The normal sequence taps both controls first.
let terminal
shortPanel.onpointerdown = event => {
  if (!event.isTrusted) return
  stats.shortDown++
  if (stats.edgeDown.length !== 1 || terminal) return
  terminal = []
  for (const type of ['pointermove', 'pointerup', 'pointercancel']) {
    document.addEventListener(type, e => { if (e.isTrusted) terminal.push(e.type) })
  }
}
turnedTarget.onpointerdown = event => {
  if (event.isTrusted) {
    stats.afterShort = outer.scrollTop
    stats.turnedDown++
  }
}
rotated.addEventListener('scroll', () => { stats.rotatedMax = Math.max(stats.rotatedMax, rotated.scrollTop) })
const edgeTarget = event => event.target === edgeChild ? 'child' : event.target === edge ? 'border' : 'other'
edge.onpointerdown = event => { if (event.isTrusted) stats.edgeDown.push(edgeTarget(event)) }
edge.onclick = event => {
  if (!event.isTrusted) return
  stats.edgeClicks.push(edgeTarget(event))
  if (terminal && event.target === edge) {
    result.textContent = 'terminal:' + JSON.stringify({
      events: terminal, controls: stats.edgeClicks, short: stats.shortDown,
      locked: stats.down, captured: stats.capture, released: stats.released, rotated: stats.turnedDown
    })
  }
}
panel.addEventListener('scroll', () => {
  stats.panelMax = Math.max(stats.panelMax, panel.scrollTop)
  stats.panelDrift = Math.max(stats.panelDrift, Math.abs(panel.scrollLeft - 24))
})
let captured
locked.onpointerdown = event => {
  if (!event.isTrusted || !event.isPrimary || event.pointerType !== 'touch') return
  stats.down++
  captured = event.pointerId
  inner.setPointerCapture(captured)
}
inner.ongotpointercapture = event => {
  if (event.target === inner && event.pointerId === captured) stats.capture++
}
inner.onpointermove = event => {
  if (event.pointerId === captured && inner.hasPointerCapture(captured)) stats.moved++
}
inner.onlostpointercapture = event => {
  if (event.target === inner && event.pointerId === captured) { stats.released++; captured = null }
}
outer.onpointercancel = event => { if (event.isTrusted) stats.cancelled++ }
outer.ontouchcancel = event => { if (event.isTrusted) stats.touchCancelled++ }
inner.addEventListener('scroll', () => {
  stats.innerDrift = Math.max(stats.innerDrift, Math.abs(inner.scrollLeft))
  stats.innerMax = Math.max(stats.innerMax, inner.scrollTop)
  if (stats.clicks === 1) stats.afterScript = inner.scrollTop
})
let latest
nested.onpointerdown = event => { latest = [event.offsetY, inner.scrollTop] }
nested.onmousedown = event => { if (!stats.nestedHits.length) event.preventDefault() }
nested.onclick = event => {
  if (!event.isTrusted || event.target !== nested) return
  stats.nestedHits.push(latest)
  stats.nestedFocus.push(document.activeElement === nested)
}
card.onpointerdown = event => {
  stats.hit = [event.clientX, event.clientY, event.offsetX, event.offsetY]
}
card.onclick = event => {
  if (!event.isTrusted || event.target !== card) return
  stats.clicks++
  stats.clickPoint = [event.clientX, event.clientY]
  stats.focus = document.activeElement === card
  stats.beforeOuter = outer.scrollTop
  inner.scrollTop = 37
}
outer.addEventListener('scroll', event => {
  if (event.target !== outer) return
  // The test drag is shorter than this threshold. Only inertia reaches it.
  if (outer.scrollTop > 170 && !stats.blockedMs) {
    const start = Date.now()
    while (Date.now() - start < 202) { /* intentional long JS turn */ }
    stats.blockedMs = Date.now() - start
  }
  stats.stickyError = Math.max(stats.stickyError, Math.abs(sticky.getBoundingClientRect().top))
})
outer.addEventListener('scrollend', event => {
  if (event.target !== outer) return
  stats.finalPosition = outer.scrollTop
  stats.output++
  result.textContent = JSON.stringify(stats)
})
