// Shared by the ordinary DOM and by the controlled React root. Only the
// fixed exercise vocabulary leaves an editor. Text from any other source
// invalidates the attempt without being recorded.
document.body.style.cssText = 'margin:0;width:300px'
const values = ['', 'ㄱ', '가', '각', '가가', '가ㄱ', '한가', '한가a', '한가ab']
const encode = value => values.indexOf(value)
const events = []
const changes = []
const transactions = new WeakMap()
let field
let area
let report
let lag = 0
let framework = ''
let renders = 0
function observe(event) {
  const t = event.target
  if (t !== field && t !== area) return
  const name = event.type
  events.push([name, t === field ? 1 : 2, encode(t.value), t.selectionStart, t.selectionEnd,
    event.inputType ?? '', !!event.isComposing, !!event.isTrusted])
  if (name === 'input' && t === field) {
    // Read the real input value before exercising rejection of an obsolete write.
    if (event.isTrusted) transactions.set(event, t.value)
    if (t.value === '각' && event.isComposing) {
      t.value = 'older render'
      t.setSelectionRange(0, 0)
    }
    if (t.value === '한가a') {
      const start = Date.now()
      while (Date.now() - start < 125) {}
      lag = Date.now() - start
      t.value = 'obsolete reply'
    }
  }
}
function mount(input, next, button) {
  input.setAttribute('aria-label','Practice input')
  next.setAttribute('aria-label','Practice area')
  field = input
  area = next
  report = button
  for (const event of ['focus','blur','compositionstart','compositionupdate','compositionend','input','beforeinput','paste']) {
    field.addEventListener(event, observe)
    area.addEventListener(event, observe)
  }
  function snapshot(event) {
    if (event.target !== area || document.activeElement !== area || field.value !== '한가ab') return
    report.textContent = JSON.stringify({events, changes, framework, renders, lag, value:encode(field.value)})
  }
  area.addEventListener('focus', snapshot)
}
const style = {display:'block', width:'300px', height:'50px', backgroundColor:'#c5dcff'}
if (CONTROLLED) {
  const React = require('react')
  const {createRoot} = require('react-dom/client')
  const {flushSync} = require('react-dom')
  framework = React.version
  function Controls() {
    const [value, update] = React.useState('')
    renders++
    return React.createElement(React.Fragment, null,
      React.createElement('input', {style, value, onChange: () => {}, onInput(event) {
        const next = transactions.get(event.nativeEvent)
        if (next == null) return
        changes.push(encode(next))
        flushSync(() => update(next))
      }}),
      React.createElement('textarea', {style: {...style, backgroundColor:'#c7ead9'}}),
      React.createElement('button', {style}, 'Record'))
  }
  const root = createRoot(document.body)
  flushSync(() => root.render(React.createElement(Controls)))
  mount(document.querySelector('input'), document.querySelector('textarea'), document.querySelector('button'))
} else {
  const control = tag => {
    const node = document.createElement(tag)
    node.style.cssText = 'display:block;width:300px;height:50px;background:#c5dcff'
    document.body.append(node)
    return node
  }
  mount(control('input'), control('textarea'), control('button'))
  area.style.backgroundColor = '#c7ead9'
  report.textContent = 'Record'
}
