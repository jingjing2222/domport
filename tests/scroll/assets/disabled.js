document.body.style.cssText = 'margin:0'
const fieldset = document.createElement('fieldset')
fieldset.style.cssText = 'display:block;margin:0;border:0;padding:0'
fieldset.disabled = true
const first = document.createElement('legend'), second = document.createElement('legend')
first.style.cssText = second.style.cssText = 'display:block;margin:0;padding:0'
const control = document.createElement('input')
control.setAttribute('type', 'checkbox')
control.id = 'subject'
control.style.cssText = 'display:block;width:58px;height:44px;margin:0'
fieldset.append(first, second)
document.body.append(fieldset)
const mouseLog = []
for (const type of ['mousemove', 'mousedown', 'mouseup']) {
  control.addEventListener(type, event => mouseLog.push(type + ':' + event.isTrusted))
}
const observations = []
for (const name of ['click', 'input', 'change']) {
  control.addEventListener(name, event => observations.push([event.type, control.checked, event.isTrusted].join(':')))
}
globalThis.take = () => [control.checked, control.disabled, control.matches(':disabled'),
  observations.splice(0).join('|')].join('/')
