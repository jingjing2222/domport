(function installRange(port,dom) {
  'use strict'
  const {failure} = dom
  const points = new WeakMap()
  const length = n => n instanceof CharacterData ? n.length : n.childNodes.length
  const index = n => n.parentNode.childNodes.indexOf(n)
  const before = n => {
    if (!n.parentNode) failure('InvalidNodeTypeError')
    return [n.parentNode,index(n)]
  }
  const after = n => {
    const p=before(n)
    p[1]++
    return p
  }
  function boundary(node,offset) {
    if (!(node instanceof Node)) throw new TypeError('Node expected')
    if (node.nodeType===10) failure('InvalidNodeTypeError')
    offset = Number(offset) >>> 0
    if (offset>length(node)) failure('IndexSizeError')
    return [node,offset]
  }
  function childUnder(ancestor,node) {
    while (node.parentNode!==ancestor) node=node.parentNode
    return node
  }
  function order([a,i],[b,j]) {
    if (a===b) return Math.sign(i-j)
    if (a.contains(b)) return index(childUnder(a,b))<i?1:-1
    if (b.contains(a)) return index(childUnder(b,a))<j?-1:1
    return (a.compareDocumentPosition(b)&Node.DOCUMENT_POSITION_FOLLOWING)?-1:1
  }
  function set(range,start,next) {
    const pair=points.get(range)
    const other=pair[+start]
    if (other[0].getRootNode()!==next[0].getRootNode() ||
        (start ? order(next,other)>0 : order(next,other)<0)) pair[+start]=next
    pair[start?0:1]=next
  }
  function process(range,mode) {
    const [a,b]=points.get(range)
    const doc=a[0].ownerDocument ?? a[0]
    const out=doc.createDocumentFragment()
    if (range.collapsed) return out
    const top=range.commonAncestorContainer
    const copy=mode!=='delete', change=mode!=='clone'
    let collapse=a
    if (!a[0].contains(b[0])) collapse=after(childUnder(top,a[0]))
    function part(node,parent) {
      if (node instanceof CharacterData) {
        const from=node===a[0]?a[1]:0
        const to=node===b[0]?b[1]:node.length
        if (copy) {
          const text=node.cloneNode()
          text.data=node.substringData(from,to-from)
          parent.appendChild(text)
        }
        if (change) node.deleteData(from,to-from)
        return
      }
      // Snapshot containment and boundaries before moving any child.
      const entries=[]
      for (const child of node.childNodes) {
        if (child.contains(a[0]) || child.contains(b[0])) entries.push([child,true])
        else if (order(a,before(child))<=0 && order(after(child),b)<=0) {
          if (copy && child.nodeType===10) failure('HierarchyRequestError')
          entries.push([child,false])
        }
      }
      for (const [child,partial] of entries) {
        if (partial && child instanceof CharacterData) part(child,parent)
        else if (partial) {
          const dest=copy?parent.appendChild(child.cloneNode(false)):null
          part(child,dest)
        } else if (copy) parent.appendChild(change?child:child.cloneNode(true))
        else node.removeChild(child)
      }
    }
    part(top,out)
    if (change) points.set(range,[collapse,collapse])
    return out
  }
  class Range {
    constructor() { points.set(this,[[document,0],[document,0]]) }
    get startContainer() { return points.get(this)[0][0] }
    get endContainer() { return points.get(this)[1][0] }
    get startOffset() { return points.get(this)[0][1] }
    get endOffset() { return points.get(this)[1][1] }
    get commonAncestorContainer() {
      let node=this.startContainer
      while (node && !node.contains(this.endContainer)) node=node.parentNode
      return node
    }
    get collapsed() { return this.startContainer===this.endContainer && this.startOffset===this.endOffset }
    setStart(n,i) { set(this,true,boundary(n,i)) }
    setEnd(n,i) { set(this,false,boundary(n,i)) }
    setStartBefore(n) { set(this,true,before(n)) }
    setStartAfter(n) { set(this,true,after(n)) }
    setEndBefore(n) { set(this,false,before(n)) }
    setEndAfter(n) { set(this,false,after(n)) }
    collapse(start=false) {
      const p=points.get(this)[start?0:1]
      points.set(this,[p,p])
    }
    selectNode(n) { points.set(this,[before(n),after(n)]) }
    selectNodeContents(n) { points.set(this,[boundary(n,0),boundary(n,length(n))]) }
    extractContents() { return process(this,'extract') }
    deleteContents() { if (!this.collapsed) process(this,'delete') }
    cloneContents() { return process(this,'clone') }
    cloneRange() {
      const other=new Range()
      points.set(other,points.get(this).slice())
      return other
    }
    insertNode(node) {
      const [start,offset]=points.get(this)[0]
      if (start instanceof CharacterData && !(start instanceof Text) ||
          start instanceof Text && !start.parentNode || start===node) failure('HierarchyRequestError')
      let ref=start instanceof Text ? start.splitText(offset) : start.childNodes[offset] ?? null
      if (ref===node) ref=ref.nextSibling
      const parent=start instanceof Text ? start.parentNode : start
      const first=this.collapsed
      parent.insertBefore(node,ref)
      if (first) this.setEnd(parent,ref?index(ref):length(parent))
    }
    surroundContents(node) {
      if ([9,10,11].includes(node.nodeType)) failure('InvalidNodeTypeError')
      for (const [endpoint] of points.get(this)) {
        for (let n=endpoint;n!==this.commonAncestorContainer;n=n.parentNode) {
          if (!(n instanceof Text)) failure('InvalidStateError')
        }
      }
      const content=this.extractContents()
      node.replaceChildren()
      this.insertNode(node)
      node.appendChild(content)
      this.selectNode(node)
    }
    getClientRects() {
      const rects=[]
      const top=this.commonAncestorContainer
      const [start,end]=points.get(this)
      if (top && !this.collapsed) {
        // A fully selected element contributes its transformed border boxes
        // once, including foreign content such as SVG text spans.
        const stack=[top]
        while (stack.length) {
          const child=stack.pop()
          if (child!==top && child instanceof Element &&
              order(start,before(child))<=0 && order(after(child),end)<=0) {
            rects.push(...child.getClientRects())
          } else if (child instanceof Text) {
            if (child.parentElement && order(start,[child,child.length])<0 &&
                order([child,0],end)<0) rects.push(...child.parentElement.getClientRects())
          } else {
            const nodes=Array.from(child.childNodes)
            for (let i=nodes.length-1;i>=0;--i) stack.push(nodes[i])
          }
        }
      }
      Object.defineProperty(rects,'item',{value:i=>rects[i>>>0] ?? null})
      return rects
    }
    getBoundingClientRect() {
      const rects=this.getClientRects()
      if (!rects.length) return new DOMRect()
      const boxes=rects.filter(r=>r.width && r.height)
      if (!boxes.length) return rects[0]
      let left=Infinity,top=Infinity,right=-Infinity,bottom=-Infinity
      for (const b of boxes) {
        left=Math.min(left,b.left)
        top=Math.min(top,b.top)
        right=Math.max(right,b.right)
        bottom=Math.max(bottom,b.bottom)
      }
      return new DOMRect(left,top,right-left,bottom-top)
    }
    detach() {}
    toString() { return this.cloneContents().textContent }
  }
  globalThis.Range=Range
  dom.define(Document.prototype,{
    createRange() {
      const range=new Range()
      points.set(range,[[this,0],[this,0]])
      return range
    }
  })
})
