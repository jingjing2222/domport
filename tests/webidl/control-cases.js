(() => {
  const report = []
  const expect = (label, observed, expected) => {
    if (JSON.stringify(observed) !== JSON.stringify(expected)) throw Error(label + ' got ' + JSON.stringify(observed))
    report.push([label, observed])
  }
  const node = document.createElement('div')
  node.setAttributeNS('urn:test', 'a:x', '1')
  node.setAttributeNS('urn:test', 'b:x', '2')
  expect('namespace prefix', [node.getAttributeNames(),node.getAttribute('a:x'),node.getAttribute('b:x'),node.outerHTML],
    [['a:x'],'2',null,'<div a:x="2"></div>'])
  const wrap = document.createElement('section')
  document.body.appendChild(wrap)
  try {
    wrap.innerHTML = '<style>input { color: rgb(9, 9, 9) } input:checked { color: rgb(1, 2, 3) }</style>' +
      '<input type="checkbox"><input type="radio" name="grp"><input type="radio" name="grp">' +
      '<select><option value="a">A</option><option value="b">B</option></select>'
    const [box,a,b] = wrap.querySelectorAll('input')
    const observer = new MutationObserver(() => {})
    observer.observe(box,{attributes:true})
    const before = getComputedStyle(box).color
    box.checked = true
    expect('checked', [box.checked,box.matches(':checked'),box.defaultChecked,observer.takeRecords().length,
      getComputedStyle(box).color.replace(/ /g,'')],[true,true,false,0,'rgb(1,2,3)'])
    box.defaultChecked = true
    box.checked = false
    expect('checked override', [box.matches(':checked'), box.defaultChecked, getComputedStyle(box).color===before],
      [false,true,true])
    observer.disconnect()
    a.checked = true
    b.checked = true
    expect('radio group', [a.checked,b.checked,wrap.querySelectorAll(':checked').length], [false,true,2])
    const select = wrap.querySelector('select')
    const selection = () => [select.selectedIndex, select.value, Array.from(select.options,o=>[o.selected,o.matches(':checked')])]
    expect('default',selection(),[0,'a',[[true,true],[false,false]]])
    select.value = 'b'
    expect('assign',selection(),[1,'b',[[false,false],[true,true]]])
    select.selectedIndex = -1
    expect('explicit empty',selection(),[-1,'',[[false,false],[false,false]]])
    const third = document.createElement('option')
    third.value = 'c'
    select.appendChild(third)
    expect('append after reset', [select.selectedIndex,select.value],[0,'a'])
    select.innerHTML = '<option disabled value="x">X</option><optgroup disabled><option value="y">Y</option></optgroup><option value="z">Z</option>'
    expect('disabled option and group', [select.selectedIndex,select.value],[2,'z'])
    select.innerHTML = '<option selected value="a"></option><option selected value="b"></option>'
    expect('last selected default',selection(),[1,'b',[[false,false],[true,true]]])
    select.options[0].selected = true
    expect('choose option',selection(),[0,'a',[[true,true],[false,false]]])
    select.multiple = true
    select.options[1].selected = true
    expect('multiple',selection(),[0,'a',[[true,true],[true,true]]])
    select.multiple = false
    expect('single again',selection(),[0,'a',[[true,true],[false,false]]])
    select.innerHTML = ''
    const option = document.createElement('option')
    option.textContent = 'Only'
    select.size = 2
    select.appendChild(option)
    expect('listbox no default', [option.selected,select.selectedIndex],[false,-1])
    select.size = 1
    expect('size reset', [option.selected,select.selectedIndex],[true,0])
    return report
  } finally {
    wrap.remove()
  }
})()
