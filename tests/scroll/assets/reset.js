document.body.style.cssText = 'margin:0'
const resetBox = document.createElement('input')
resetBox.type = 'checkbox'
resetBox.style.cssText = 'display:block;margin:0;width:60px;height:50px'
document.body.append(resetBox)
const activation = []
for (const type of ['click', 'input', 'change']) {
  resetBox.addEventListener(type, event => {
    activation.push([type, +resetBox.checked, +event.isTrusted].join(':'))
    if (type === 'click') resetBox.checked = false
  })
}
globalThis.takeActivation = () => activation.splice(0).join('|')
globalThis.resetCases = () => {
  const traces = []
  const run = fn => {
    fn()
    traces.push(takeActivation())
  }
  const mouse = (button = 0) => resetBox.dispatchEvent(new MouseEvent('click', { button, cancelable: true }))
  run(() => resetBox.click())
  run(() => resetBox.dispatchEvent(new Event('click')))
  run(() => mouse(2))
  run(() => mouse())
  resetBox.disabled = true
  run(() => resetBox.click())
  run(() => mouse())
  resetBox.disabled = false
  resetBox.addEventListener('click', event => event.preventDefault(), { once: true })
  run(() => traces.push(String(mouse())))
  resetBox.type = 'radio'
  run(() => resetBox.click())
  resetBox.type = 'checkbox'
  resetBox.addEventListener('click', () => resetBox.remove(), { once: true })
  run(() => resetBox.click())
  return traces.join('/')
}
