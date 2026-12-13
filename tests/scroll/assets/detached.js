function makeChoice() {
  const item = document.createElement('input')
  item.type = 'radio'
  item.name = 'detached'
  return item
}
const attached = makeChoice()
document.body.append(attached)
attached.checked = true
globalThis.detachedRollback = (rootKind, edit = '') => {
  const old = makeChoice(), next = makeChoice()
  const root = rootKind === 'fragment' ? document.createDocumentFragment()
    : rootKind === 'input' ? old : document.createElement('section')
  if (root !== old) root.append(old)
  root.append(next)
  old.checked = true
  const state = () => [old.checked, next.checked, attached.checked].join(',')
  const trace = [state()]
  next.addEventListener('click', event => {
    trace.push(state())
    if (edit === 'name') old.name = 'different'
    if (edit === 'tree') old.remove()
    if (edit === 'target') next.name = 'other'
    if (edit === 'form') {
      const form = document.createElement('form')
      root.append(form)
      form.append(old)
    }
    if (edit === 'type') old.type = 'checkbox'
    event.preventDefault()
  })
  next.addEventListener('input', () => trace.push('input'))
  next.addEventListener('change', () => trace.push('change'))
  next.click()
  trace.push(state())
  return trace.join('|')
}
