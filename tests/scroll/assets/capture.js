const capLog = []
const [h, a, b] = ['h', 'a', 'b'].map(name => {
  const el = document.createElement('div')
  el.id = name
  el.style.cssText = 'width:64px;height:52px'
  document.body.append(el)
  return el
})
let contactId
h.addEventListener('pointerdown', event => {
  contactId = event.pointerId
  a.setPointerCapture(contactId)
})
function changeCapture(mode) {
  if (mode !== 'detach') b.setPointerCapture(contactId)
  if (mode === 'detach' || mode === 'replace') a.remove()
  if (mode === 'pending') b.remove()
  if (mode === 'release') a.addEventListener('lostpointercapture', () => b.releasePointerCapture(contactId), { once: true })
  if (mode === 'during') a.addEventListener('lostpointercapture', () => b.remove(), { once: true })
}
for (const type of ['gotpointercapture', 'lostpointercapture', 'pointermove', 'pointerup']) {
  for (const node of [document, h, a, b]) node.addEventListener(type, event => {
    if (node !== event.target || event.pointerId !== contactId) return
    const name = node === document ? 'document' : node.id
    const kind = type.replace('pointer', '').replace('capture', '')
    const active = node !== document && node.hasPointerCapture(event.pointerId)
    capLog.push(kind + '@' + name + (active ? '+' : ''))
  })
}
function duringGain(mode) {
  a.addEventListener('gotpointercapture', () => {
    if (mode === 'release') a.releasePointerCapture(contactId)
    if (mode === 'transfer') b.setPointerCapture(contactId)
  }, { once: true })
}
