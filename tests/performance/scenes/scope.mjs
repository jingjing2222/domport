import assert from 'node:assert/strict'

const color=/^#[\da-f]{8}$/
const decimal=/^[1-9]\d{0,19}$/
const id=n=>typeof n==='string'&&decimal.test(n)&&BigInt(n)<=0xffffffffffffffffn
const serial=n=>id(n)||Number.isSafeInteger(n)&&n>0
const rect=r=>Array.isArray(r)&&r.length===4&&r.every(Number.isFinite)&&r[2]>0&&r[3]>0
const intersects=([x,y,w,h],[l,t,d,b])=>x<l+d&&l<x+w&&y<t+b&&t<y+h
const clean=t=>t.trim().replace(/\s+/g,' ')

// The marker describes the measured peer. A reference label, an old native
// generation, or the first link's color cannot stand in for its container.
export function verifyScope(marker,host,events,viewport) {
  const {scope}=marker
  assert(['domport','native'].includes(host)&&scope.host===host)
  const {element,labels}=scope
  assert(id(element.view)&&typeof element.id==='string'&&typeof element.tag==='string'&&element.tag)
  assert(typeof element.selector==='string'&&element.selector&&element.selector.length<=512)
  const screen=[0,0,viewport.width,viewport.height]
  assert(rect(marker.rect)&&intersects(marker.rect,screen))
  if(host==='domport'){
    assert(serial(element.generation)&&serial(element.revision))
    assert(events.some(e=>e.kind==='mount'&&serial(e.generation)&&serial(e.revision)&&
      String(e.generation)===String(element.generation)&&String(e.revision)===String(element.revision)))
    assert(rect(element.layout)&&element.layout.every((v,i)=>Math.abs(v-marker.rect[i])<=1))
  }
  assert(Array.isArray(labels)&&labels.length>0)
  const seen=new Set(),members=[]
  for(const label of labels){
    assert(id(label.view)&&!seen.has(label.view))
    seen.add(label.view)
    assert.equal(typeof label.marker,'boolean')
    assert(Number.isSafeInteger(label.frameDepth)&&label.frameDepth>=0)
    assert.equal(label.owner,label.frameDepth===0&&!label.marker)
    assert(rect(label.rect)&&intersects(label.rect,marker.rect)&&intersects(label.rect,screen))
    assert.match(label.color,color)
    assert(typeof label.text==='string'&&clean(label.text))
    assert.match(label.pixelSHA256,/^[\da-f]{64}$/)
    assert(Number.isSafeInteger(label.ink)&&label.ink>0)
    if(label.owner)members.push(label)
  }
  assert(members.some(label=>label.color===marker.color))
  assert.equal(clean(members.map(label=>label.text).join(' ')),marker.text)
  return scope
}

// Compare against the independently authenticated peer frame. The extra
// runs are still mandatory even though innerText excludes generated list
// labels and the contents of child documents. Adjacent line fragments of
// the same style may be split differently by the native text backends.
export function verifyInventory(scope,frame) {
  const {element,labels}=scope
  const {marker,items}=frame
  for(const name of ['tag','id','selector'])assert.equal(element[name],marker[name])
  const extras=rows=>{
    const groups=new Map()
    for (const run of rows){
      if(run.owner || (!run.marker && !run.frameDepth) || !intersects(run.rect,marker.rect))continue
      const text=clean(run.text)
      if(!text)continue
      const key=[run.frameDepth,Boolean(run.marker),run.color].join('/')
      groups.set(key,(groups.get(key)??'')+text.replace(/\s/g,''))
    }
    return groups
  }
  assert.deepEqual(extras(labels),extras(items.filter(item=>item.kind==='text')),
    'Missing or different mounted list label or nested document text')
}
