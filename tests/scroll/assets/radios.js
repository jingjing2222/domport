document.body.style.cssText = 'margin:0'
const [next, separate, old] = Array.from({ length:3 }, () => {
  const el = document.createElement('input')
  el.type = 'radio'
  el.name = 'choice'
  el.style.cssText = 'display:block;margin:0;width:60px;height:50px'
  return el
})
const one = document.createElement('form'), two = document.createElement('form')
one.id = 'one'
two.id = 'two'
next.setAttribute('form', 'one')
separate.setAttribute('form', 'two')
document.body.append(next, separate, one, two)
one.append(old)
old.checked = true
separate.checked = true
globalThis.choices = () => [next.checked, old.checked, separate.checked]
globalThis.duringClick = []
next.addEventListener('click', event => {
  duringClick.push(choices())
  if (duringClick.length === 1) event.preventDefault()
})
