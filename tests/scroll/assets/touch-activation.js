const editor = document.createElement('input')
editor.type = 'password'
editor.style.cssText = 'display:block;width:160px;height:36px'
const submit = document.createElement('input')
submit.type = 'submit'
submit.id = 'submit'
submit.style.cssText = 'display:block;width:160px;height:36px'
document.body.append(editor, submit)
editor.focus()
const trace = []
let block = ''
editor.addEventListener('blur', () => trace.push('blur'))
for (const name of ['pointerdown', 'touchstart', 'pointerup', 'touchend', 'mousemove', 'mousedown', 'mouseup', 'click']) {
  submit.addEventListener(name, event => {
    trace.push(event.isTrusted ? name : 'untrusted')
    if (event.type === block || event.type === 'click') event.preventDefault()
  }, { passive: false })
}
