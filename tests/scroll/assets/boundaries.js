// Reused by the native-input VM tests and the browser touch reference.
document.body.style.cssText = 'margin:0'
const panel = document.createElement('div')
const child = document.createElement('div')
const peer = document.createElement('div')
panel.style.height = '60px'
child.style.height = '40px'
peer.style.height = '20px'
document.body.append(panel)
panel.append(child, peer)
const boundaryTrace = []
const nodeName = node => node === null ? '-' : node === child ? 'child' : node === peer ? 'peer' :
  node === panel ? 'panel' : node === document.body ? 'body' : node === document.documentElement ? 'html' : '?'
for (const element of [document.documentElement, document.body, panel, child, peer]) {
  for (const type of ['pointerenter', 'pointerleave']) {
    element['on' + type] = event => {
      if (event.target !== element || event.currentTarget !== element || event.eventPhase !== 2 ||
          event.bubbles || event.cancelable || event.composed || !event.isTrusted) boundaryTrace.push('invalid')
      boundaryTrace.push(type.slice(7) + ':' + nodeName(element) + ':' + nodeName(event.relatedTarget))
    }
  }
}
for (const type of ['pointerover', 'pointerdown', 'pointermove', 'pointerup', 'pointercancel', 'pointerout']) {
  panel.addEventListener(type, event => {
    boundaryTrace.push(type.slice(7) + ':' + nodeName(event.target) + ':' + nodeName(event.relatedTarget))
  })
}
