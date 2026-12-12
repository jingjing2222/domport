(() => {
  const report = []
  const expect = (label, observed, expected) => {
    if (JSON.stringify(observed) !== JSON.stringify(expected)) throw Error(label + ' got ' + JSON.stringify(observed))
    report.push([label, observed])
  }
  const inert = document.implementation.createHTMLDocument('Sandbox')
  expect('inert document', [inert instanceof Document, inert !== document, inert.title,
    inert.defaultView, inert.ownerDocument, inert.documentElement.ownerDocument === inert,
    inert.implementation === inert.implementation, inert.implementation !== document.implementation],
    [true,true,'Sandbox',null,null,true,true,true])
  inert.body.innerHTML = '<form><input /></form><form></form><script>throw Error("inert")</script>'
  expect('fragment in a secondary document', [inert.forms.length, inert.forms[0].firstChild.ownerDocument === inert,
    inert.body.parentNode === inert.documentElement, inert.body.isConnected, document.contains(inert.body)],
    [2,true,true,true,false])
  {
    const root = inert.createElement('section')
    root.innerHTML = '<b>A</b><aside><i>B</i></aside><div><em>C</em><!--d--><u>E</u></div>'
    const tree = inert.createTreeWalker(root)
    expect('tree walker defaults', [tree instanceof TreeWalker, tree.root === root, tree.currentNode === root,
      tree.whatToShow, tree.filter, tree.parentNode()], [true,true,true,4294967295,null,null])
    const filter = { acceptNode(node) {
      if (this !== filter) throw Error('NodeFilter callback receiver')
      return node.localName === 'aside' ? NodeFilter.FILTER_REJECT :
        node.localName === 'div' ? NodeFilter.FILTER_SKIP : NodeFilter.FILTER_ACCEPT
    }}
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT, filter)
    expect('pruning and skipping', [walker.firstChild().localName, walker.nextSibling().localName,
      walker.nextSibling().localName, walker.nextSibling(), walker.currentNode.localName,
      walker.parentNode() === root, walker.lastChild().localName, walker.previousSibling().localName,
      walker.previousSibling().localName, walker.previousSibling()], ['b','em','u',null,'u',true,'u','em','b',null])
    walker.currentNode = root
    const fwd = [], rev = []
    for (let n; n = walker.nextNode();) fwd.push(n.localName)
    for (let n; n = walker.previousNode();) rev.push(n.localName)
    expect('both tree orders',[fwd,rev],[['b','em','u'],['em','b','section']])
    const text = document.createTreeWalker(root, NodeFilter.SHOW_COMMENT | NodeFilter.SHOW_TEXT)
    expect('non-element nodes', [text.firstChild().data,text.nextSibling().data,text.nextNode().data,
      text.nextSibling().data,text.currentNode.nodeType,text.nextNode().data],['A','B','C','d',8,'E'])
    const extra = inert.createTextNode('new')
    root.appendChild(extra)
    expect('live tree edges', [text.nextNode() === extra,text.nextNode(),text.currentNode === extra],[true,null,true])
    let recursive = true
    const reentrant = document.createTreeWalker(root, -1, () => {
      if (recursive) reentrant.nextNode()
      return NodeFilter.FILTER_ACCEPT
    })
    let problem
    try { reentrant.nextNode() } catch (error) { problem = error.name }
    recursive = false
    expect('active filter reset',[problem,reentrant.currentNode === root,
      reentrant.nextNode() === root.firstChild],['InvalidStateError',true,true])
    const assign = []
    for (const value of [null, {}, 1]) {
      try { walker.currentNode = value } catch (error) { assign.push(error.name) }
    }
    expect('walker current node conversion', assign, ['TypeError','TypeError','TypeError'])
  }
  {
    const element = inert.createElement('div')
    const attrs = element.attributes
    element.setAttribute('data-tag','one')
    const attr = element.getAttributeNode('DATA-TAG')
    expect('attribute identity', [attrs instanceof NamedNodeMap, attrs === element.attributes,
      attrs.item(0) === attr, attrs[0] === attr, attrs['data-tag'] === attr, attr instanceof Attr,
      attr instanceof Node, attr.nodeType, attr.name, attr.nodeValue, attr.ownerDocument === inert,
      attr.ownerElement === element, attr.isConnected, !!attr.firstChild], [true,true,true,true,true,
      true,true,2,'data-tag','one',true,true,false,false])
    attr.value = 'two'
    expect('through attribute',element.getAttribute('data-tag'),'two')
    element.setAttribute('data-tag', 'three')
    expect('through element',attr.value,'three')
    element.removeAttribute('data-tag')
    element.setAttribute('data-tag', 'four')
    expect('detached attribute', [attrs.length, attr.ownerElement, attr.textContent, attr === attrs[0]],
      [1,null,'three',false])
    expect('replacement',[element.setAttributeNode(attr).value, element.getAttribute('data-tag'),
      attrs[0] === attr],['four','three',true])
    const ns = document.createAttributeNS('urn:test','x:label')
    ns.nodeValue = 42
    attrs.setNamedItemNS(ns)
    expect('namespaced attributes', [ns.prefix, ns.localName, attrs.getNamedItemNS('urn:test','label') === ns,
      ns.ownerDocument === inert, [...attrs].map(node => [node.name,node.value]),attrs.item(2)],
      ['x','label',true,true,[['data-tag','three'],['x:label','42']],null])
    const attempts = []
    for (const action of [() => inert.body.setAttributeNode(attr), () => attrs.removeNamedItem('missing'),
      () => inert.body.appendChild(attr)]) {
      try { action() } catch (error) { attempts.push(error.name) }
    }
    expect('attribute failures',attempts,['InUseAttributeError','NotFoundError','HierarchyRequestError'])
    const copy = ns.cloneNode()
    expect('attribute clone', [copy.isEqualNode(ns),copy.ownerElement,copy.name,copy.nodeValue,
      attrs.removeNamedItemNS('urn:test','label') === ns,ns.ownerElement], [true,null,'x:label','42',true,null])
  }
  const isolated = inert.createElement('article')
  isolated.textContent = 'retained'
  inert.body.appendChild(isolated)
  isolated.remove()
  expect('retained secondary owner', [isolated.ownerDocument === inert, isolated.isConnected,
    isolated.firstChild.ownerDocument === inert, isolated.cloneNode(true).ownerDocument === inert],
    [true,false,true,true])
  const imported = document.importNode(isolated,true)
  const adopted = document.adoptNode(isolated)
  expect('adoption and import', [adopted === isolated, adopted.firstChild.ownerDocument === document,
    imported !== isolated, imported.ownerDocument === document, imported.firstChild.ownerDocument === document],
    [true,true,true,true,true])
  inert.body.appendChild(adopted)
  expect('cross-document insertion', [adopted.ownerDocument === inert, adopted.firstChild.ownerDocument === inert,
    inert.getElementsByTagName('article')[0] === adopted], [true,true,true])
  const base = inert.createElement('base')
  base.href = 'https://EXAMPLE.test:443/one/page.html'
  inert.head.appendChild(base)
  const anchor = inert.createElement('a')
  anchor.href = '../other path?q=1#two'
  expect('hyperlink resolution', [String(anchor),anchor.origin,anchor.protocol,anchor.host,
    anchor.getAttribute('href')], ['https://example.test/other%20path?q=1#two','https://example.test',
    'https:','example.test','../other path?q=1#two'])
  anchor.port = '8443'
  anchor.search = 'x=2'
  anchor.hash = 'new place'
  expect('hyperlink setters', [anchor.href,anchor.pathname,anchor.hostname,anchor.port],
    ['https://example.test:8443/other%20path?x=2#new%20place','/other%20path','example.test','8443'])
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
    const original = document.createElement('option')
    original.textContent = 'A'
    const copied = original.cloneNode(true)
    expect('clone option state', [copied.hasAttribute('value'), copied.isEqualNode(original)], [false,true])
    copied.textContent = 'B'
    expect('clone option follows text',copied.value,'B')
    const group = document.createElement('div')
    group.innerHTML = '<div><input name="grp" type="radio" checked></div>'
    wrap.appendChild(group)
    const radio = group.querySelector('input')
    expect('insert radio subtree',[a.checked,b.checked,radio.checked,radio.matches(':checked')],[false,false,true,true])
    const forms = document.createElement('div')
    forms.innerHTML = '<form id="f"><input type="radio" name="s"><input type="radio" name="s" form="absent"></form>'+
      '<input type="radio" name="s" form="f"><input type="radio" name="s">'
    const [inside,missing,outside,loose] = forms.querySelectorAll('input')
    const form = forms.firstElementChild
    expect('detached form fallback',[inside.form === form,missing.form === form,outside.form === null],[true,true,true])
    wrap.appendChild(forms)
    const members = form.elements
    expect('external form members',[members.length,members[0] === inside,members[1] === outside,missing.form === null],[2,true,true,true])
    inside.checked = true
    outside.checked = true
    missing.checked = true
    const states = () => Array.from(forms.querySelectorAll('input'), n => [n.checked, n.matches(':checked')])
    expect('radio with explicit form',states(),[[false,false],[true,true],[true,true],[false,false]])
    form.id = 'new'
    expect('changed owner', [members.length, outside.form === null, missing.checked, outside.checked],[1,true,false,true])
    loose.checked = true
    expect('ownerless radios',states(),[[false,false],[false,false],[false,false],[true,true]])
    form.id = 'f'
    outside.checked = true
    inside.checked = true
    expect('restored owner',states(),[[true,true],[false,false],[false,false],[true,true]])
    for (const ids of [['x','y'],['y','x']]) {
      const box = document.createElement('div')
      box.innerHTML = '<section><form id="x"></form><form id="y"></form></section>' +
        ids.map(key => '<input name="joined" type="radio" checked form="' + key + '">').join('')
      expect('detached markup ' + ids.join(), Array.from(box.querySelectorAll('input'), n => n.checked), [true,true])
      wrap.appendChild(box)
      expect('connected owners ' + ids.join(), Array.from(box.querySelectorAll('input'), n => n.form.id), ids)
      box.firstElementChild.remove()
      expect('two form removals ' + ids.join(), Array.from(box.querySelectorAll('input:checked'),
        item => item.getAttribute('form')), ['y'])
      box.remove()
    }
    let reads = 0
    const obj = {get value() {return ++reads}}
    const cyclic = {obj,ref:obj,map:new Map([[obj,obj]])}
    cyclic.self = cyclic
    const copiedGraph = structuredClone(cyclic)
    expect('structured data getter', [reads,copiedGraph.ref.value,copiedGraph.obj===copiedGraph.ref,
      copiedGraph.map.get(copiedGraph.obj)===copiedGraph.obj,copiedGraph.self===copiedGraph],[1,1,true,true,true])
    const throwing = new Error('getter failure')
    let caught
    try {structuredClone({get value() {throw throwing}})} catch (error) {caught=error}
    expect('getter exception',caught === throwing,true)
    const number = new Number(7)
    number.valueOf = () => 0
    const boxed = structuredClone([number,number,new Boolean(false),Object(7n),new String('abc')])
    expect('boxed primitives',[boxed[0] === boxed[1], boxed[0] !== number, boxed[0] instanceof Number,
      boxed[0].valueOf(), boxed[2].valueOf(), boxed[3].valueOf()===7n, boxed[4].valueOf()],
      [true,true,true,7,false,true,'abc'])
    const sparse = new Array(27)
    sparse[5] = number
    sparse.link = sparse
    const snap = structuredClone(sparse)
    expect('sparse array', [snap.length, 0 in snap, 5 in snap, snap.link === snap],[27,false,true,true])
    const data = new Uint8Array([7,9,1])
    const view = new DataView(data.buffer,1,2)
    const binary = structuredClone({view, data, buffer:data.buffer})
    expect('binary aliases',[binary.view.buffer === binary.data.buffer, binary.buffer === binary.data.buffer,
      binary.buffer !== data.buffer, binary.view.getUint8(0)],[true,true,true,9])
    const stamp = new Date(3), pattern = /value/gi
    let species = 0
    Object.defineProperty(data.buffer,'constructor',{get(){species++;return ArrayBuffer}})
    Object.defineProperty(pattern,'source',{get(){species++;return 'fake'}})
    const snapshot = structuredClone({data,stamp,pattern,get change(){data[0]=42;stamp.setTime(9);return true}})
    expect('internal slot snapshot',[species,snapshot.data[0],snapshot.stamp.getTime(),
      snapshot.pattern.source,snapshot.pattern.flags],[0,7,3,'value','gi'])
    const e = new TypeError('oops',{cause:number})
    const result = structuredClone([e,number,e])
    expect('cloned error',[result[0] instanceof TypeError, result[0].message],[true,'oops'])
    // Record the engine-specific observations separately. The runtime asserts
    // the full alias/cause contract in cases.rs.
    report.push(['error alias and cause', [result[0] === result[2],result[0].cause===result[1]]])
    for (const bad of [Object(Symbol('a')), new Proxy({},{}),new WeakMap(), new Set([()=>1])]) {
      let error
      try { structuredClone(bad) } catch (cause) {error=cause}
      expect('unsupported data',error?.name,'DataCloneError')
    }
    const channel = new MessageChannel()
    channel.port1.postMessage(obj)
    channel.port1.close()
    channel.port2.close()
    expect('message getter',reads,2)
    return report
  } finally {
    wrap.remove()
  }
})()
