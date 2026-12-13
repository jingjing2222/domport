// This file is the exact QuickJS source for both native editor hosts.
document.body.style.cssText = 'margin:0;width:300px'
function control(tag, height, color) {
  const element = document.createElement(tag)
  element.style.cssText = 'display:block;width:300px;height:' + height + 'px;background:' + color
  document.body.append(element)
  return element
}
const field = control('input', 54, '#e2eefc')
const area = control('textarea', 78, '#f2f4f7')
const finish = control('button', 52, '#2160ab')
finish.textContent = 'Record observations'
area.value = 'A👩🏽‍💻Z'
const events = []
let emoji = null
let lagMs = 0
for (const target of [field, area]) {
  for (const name of ['focus', 'compositionstart', 'compositionupdate', 'compositionend',
    'paste', 'beforeinput', 'input', 'change', 'blur']) {
    target.addEventListener(name, event => {
      events.push({ type: name, target: target.localName, value: target.value, data: event.data ?? '',
        start: target.selectionStart, end: target.selectionEnd, inputType: event.inputType ?? '',
        composing: event.isComposing ?? false, trusted: event.isTrusted, cancelable: event.cancelable })
      if (name === 'beforeinput' && event.data === '!') event.preventDefault()
      if (name === 'focus' && target === area && emoji == null) {
        area.setRangeText('나', 2, 5, 'end')
        emoji = [area.value, area.selectionStart, area.selectionEnd]
      }
      if (name !== 'input') return
      const value = target.value
      if (event.isComposing && (value === '각' || value.endsWith('닭'))) {
        // A controlled redraw must not take ownership of active IME spans.
        target.value = 'older render'
        target.setSelectionRange(0, 0)
      } else if (value === '한가a') {
        // A second native edit is made in the same UI turn. This reply
        // carries an older native sequence and must never reach the editor.
        const start = Date.now()
        while (Date.now() - start < 125) {}
        lagMs = Date.now() - start
        target.value = 'obsolete reply'
      } else {
        target.value = value
      }
    })
  }
}
finish.onclick = event => {
  if (!event.isTrusted) return
  finish.textContent = JSON.stringify({ events, value: field.value, area: area.value, emoji, lagMs })
}
