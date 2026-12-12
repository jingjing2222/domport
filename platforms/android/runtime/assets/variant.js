(() => {
  const panel = document.createElement('div')
  panel.style.width = '111px'
  panel.style.height = '48px'
  panel.style.width = '173px'
  panel.style.backgroundColor = 'red'
  document.body.appendChild(panel)
  if (panel.offsetWidth !== 173) throw new Error('variant read')
  panel.addEventListener('click', () => {
    panel.style.width = '241px'
    panel.style.backgroundColor = 'blue'
    if (panel.offsetWidth !== 241) throw new Error('variant click')
  })
})()
