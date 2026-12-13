// Shared source bytes for direct UIKit, Android View and device probes.
document.body.style.cssText = 'width:300px;margin:0;background:#ffffff'
function make(tag, height, attributes = {}, parent = document.body) {
  const node = document.createElement(tag)
  node.style.cssText = 'display:block;width:300px;height:' + height + 'px'
  for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, value)
  parent.append(node)
  return node
}
const heading = make('h1', 38)
const label = make('label', 28, { for: 'reader' })
const input = make('input', 46, { id: 'reader', required: '', 'aria-describedby': 'instructions' })
const action = make('div', 48, { role: 'button', tabindex: '0', 'aria-label': 'Save reader', 'aria-pressed': 'false' })
const paint = make('div', 48, {}, action)
const disabled = make('button', 40, { disabled: '' })
const reminders = make('div', 36, { role: 'checkbox', 'aria-checked': 'false' })
const copies = make('div', 36, { role: 'slider', 'aria-label': 'Number of copies', 'aria-valuemin': '1',
  'aria-valuemax': '9', 'aria-valuenow': '3', step: '2' })
const privacy = make('a', 36, { href: '#privacy' })
const status = make('div', 36, { role: 'status', 'aria-live': 'polite' })
const writing = make('div', 42)
const hint = make('div', 1, { id: 'instructions', hidden: '' })
const ignored = make('div', 1, { 'aria-hidden': 'true' })
make('button', 1, { 'aria-label': 'Never announce this button' }, ignored)
heading.textContent = 'Reader list'
label.textContent = 'Your name'
input.style.background = '#e6efff'
hint.textContent = 'Enter a first name'
paint.style.background = '#b3e4db'
paint.textContent = 'Save reader'
disabled.style.background = '#607189'
disabled.textContent = 'Unavailable'
reminders.textContent = 'Reminders'
copies.textContent = 'Number of copies 3'
privacy.textContent = 'Privacy'
writing.textContent = '안녕 World שלום'
status.textContent = 'Waiting'
let count = 0
action.onclick = event => {
  if (!event.isTrusted || event.target !== action || !input.value) {
    status.textContent = 'Invalid activation'
    return
  }
  ++count
  action.style.display = 'contents'
  action.setAttribute('aria-label', 'Save again')
  action.setAttribute('aria-pressed', 'true')
  reminders.setAttribute('aria-checked', 'true')
  paint.textContent = 'Save again'
  status.textContent = (count === 1 ? 'Saved ' : 'Updated ' + count + ' ') + input.value
}
disabled.onclick = () => { status.textContent = 'Disabled action ran' }
reminders.onclick = () => {
  reminders.setAttribute('aria-checked', String(reminders.getAttribute('aria-checked') !== 'true'))
}
copies.addEventListener('input', e => {
  if (e.isTrusted) copies.textContent = 'Number of copies ' + copies.getAttribute('aria-valuenow')
})
