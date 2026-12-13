document.body.style.cssText = 'margin:0'
const target = document.createElement('div')
target.style.cssText = 'width:64px;height:64px;padding:4px;border:10px solid blue;border-top-width:6px;transform-origin:0 0;transform:scale(2,3)'
document.body.append(target)
globalThis.offsets = []
document.body.addEventListener('pointerdown', e => {
  offsets.push([e.target === target, e.offsetX, e.offsetY])
})
