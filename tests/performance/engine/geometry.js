(complex => {
  'use strict'
  const sheet = document.createElement('style')
  sheet.textContent = [
    'main { width:352px; padding:4px; background:#f0f9ff; --ink:#334155 }',
    'article { box-sizing:border-box; margin:1px; padding:2px; background:white; color:var(--ink) }',
    'article[data-selected] { background:#0e7490; --ink:white }',
    'article[data-selected] + article { margin-top:3px }',
    'article:nth-child(4n) { padding-left:5px }',
    'p { height:14px; margin:0; display:block; color:inherit }',
    'b { height:4px; display:block; background:currentColor }',
    complex ? 'main { display:grid; grid-template-columns:1fr 1fr; gap:3px } article { display:flex; flex-direction:column }' : ''
  ].join('\n')
  document.head.appendChild(sheet)
  const root = document.createElement('main')
  const cards = []
  for (let i = 0; i < 16; i++) {
    const card = document.createElement('article')
    card.id = 'card-' + i
    const text = document.createElement('p')
    text.textContent = 'Article ' + i
    const meter = document.createElement('b')
    meter.style.width = (10 + i) + '%'
    card.append(text, meter)
    cards.push(card)
    root.appendChild(card)
  }
  document.body.appendChild(root)
  let last = null
  globalThis.mutate = n => {
    const card = cards[(n * 7) % cards.length]
    if (last) last.removeAttribute('data-selected')
    card.setAttribute('data-selected', String(n))
    card.style.height = (32 + n % 11) + 'px'
    card.firstChild.firstChild.data = 'Story ' + n
    card.lastChild.style.width = (31 + n % 60) + '%'
    if (n % 5 === 0) root.insertBefore(card, root.firstChild)
    if (n % 7 === 0) root.style.width = (n % 2 ? 340 : 352) + 'px'
    last = card
  }
  function measure(element) {
    const r = element.getBoundingClientRect()
    const style = getComputedStyle(element)
    return [element.id, r.x, r.y, r.width, r.height, element.offsetWidth, element.offsetHeight,
      style.color, style.backgroundColor, style.paddingLeft, style.marginTop]
  }
  globalThis.readGeometry = () => {
    const all = [measure(root)]
    for (const card of root.children) {
      all.push(measure(card), measure(card.firstChild), measure(card.lastChild))
    }
    return JSON.stringify(all)
  }
  globalThis.unchangedReads = () => {
    let total = 0
    for (let n = 0; n < 32; n++) {
      const card = cards[(n * 3) % cards.length]
      total += card.offsetWidth + card.offsetHeight + card.getBoundingClientRect().width
    }
    return total
  }
})
