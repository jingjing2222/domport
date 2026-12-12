import assert from 'node:assert/strict'
import test from 'node:test'
import {verifyInventory,verifyScope} from './scope.mjs'

test('composite marker rejects stale ownership, missing ink, wrong foreground and label substitution',()=>{
  const rect=[4,6,100,150],color='#556677ff'
  const element={tag:'section',id:'read',view:'9',selector:'#read',generation:5,revision:6,layout:rect}
  const text=(view,word,marker,frameDepth)=>({view,text:word,color,rect,marker,frameDepth,
    owner:!marker&&!frameDepth,ink:12,pixelSHA256:'d'.repeat(64)})
  const labels=[text('10','Read',false,0),text('11','1.',true,0),text('13','Weather',false,1)]
  const marker={color,rect,text:'Read',scope:{host:'domport',element,labels}}
  const run=m=>verifyScope(m,'domport',[{kind:'mount',generation:5,revision:6}],{width:310,height:509,scale:2})
  assert.deepEqual(run(marker),marker.scope)
  const frame={marker:{tag:'section',selector:'#read',id:'read',rect},items:labels.map(label=>({kind:'text',...label}))}
  verifyInventory(marker.scope,frame)
  for(const labels of [marker.scope.labels.slice(1,2),marker.scope.labels.slice(2),
      marker.scope.labels.map(x=>({...x,color:'#000000ff'}))]) {
    assert.throws(()=>verifyInventory({element,labels},frame))
  }
  for(const modify of [m=>m.scope.element.generation++,m=>m.scope.element.revision--,
    m=>m.scope.labels[0].ink=0,m=>m.scope.labels[1].marker=false,m=>m.scope.labels[2].owner=true,
    m=>m.scope.labels[1].view='10',m=>m.color='#000000ff',m=>m.text='Read 1. Weather',
    m=>m.scope.labels[0].rect=[400,5,34,12],m=>m.scope.element.layout=[4,6,9,50]]){
    const invalid=structuredClone(marker)
    modify(invalid)
    assert.throws(()=>run(invalid))
  }
})
