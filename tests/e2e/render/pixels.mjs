import assert from 'node:assert/strict'
import { crc32, inflateSync } from 'node:zlib'

// Decode the complete OS screenshot. Measure the longest solid run and its
// vertical extent independently, before consulting the native tree or density.
export function measure(image, rgb) {
  assert.equal(image.subarray(0,8).toString('hex'),'89504e470d0a1a0a')
  assert.equal(image.toString('ascii',12,16),'IHDR')
  const width = image.readUInt32BE(16), height = image.readUInt32BE(20)
  assert.ok(width >= 200 && height >= 200 && width*height <= 20_000_000)
  assert.equal(image[24],8)
  const channels = {2:3,6:4}[image[25]]
  assert.ok(channels && !image[26] && !image[27] && !image[28])
  const compressed = []
  let end = false
  for (let i=8;i<image.length;) {
    const size = image.readUInt32BE(i)
    const type = image.toString('ascii',i+4,i+8)
    const next = i+size+12
    assert.ok(!end && next<=image.length)
    assert.equal(crc32(image.subarray(i+4,next-4)),image.readUInt32BE(next-4),'Damaged PNG chunk')
    if(type==='IDAT') compressed.push(image.subarray(i+8,next-4))
    if(type==='IEND') end=true
    i=next
  }
  assert.ok(end)
  const stride=width*channels+1
  const bytes=inflateSync(Buffer.concat(compressed),{maxOutputLength:height*stride})
  assert.equal(bytes.length,height*stride)
  const rows=[]
  let best=0
  for(let y=0;y<height;y++) {
    const start=stride*y
    const type=bytes[start]
    assert.ok(type<=4)
    let row=0, x0=-1, span=0
    for(let i=start+1;i<start+stride;i++) {
      const x=i-start-1
      const a=x>=channels?bytes[i-channels]:0
      const b=y?bytes[i-stride]:0
      const c=y&&x>=channels?bytes[i-stride-channels]:0
      if(type===1) bytes[i]+=a
      if(type===2) bytes[i]+=b
      if(type===3) bytes[i]+=(a+b)>>1
      if(type===4) {
        const p=a+b-c, da=Math.abs(p-a), db=Math.abs(p-b), dc=Math.abs(p-c)
        bytes[i]+=da<=db&&da<=dc?a:db<=dc?b:c
      }
      if((x+1)%channels!==0) continue
      const k=i-channels+1
      if(bytes[k]===rgb[0] && bytes[k+1]===rgb[1] && bytes[k+2]===rgb[2] &&
          (channels===3||bytes[k+3]===255)) {
        span++
        if(span>row) {row=span;x0=(x+1)/channels-span}
      } else span=0
    }
    rows.push([x0,row])
    if(row>rows[best][1]) best=y
  }
  const [x,w]=rows[best]
  if(w<64) return null
  const same=y=>rows[y]?.[0]===x && rows[y][1]===w
  let y=best, last=best
  while(same(y-1)) y--
  while(same(last+1)) last++
  return {x,y,width:w,height:last-y+1,rgb}
}

export function box(tree, platform, density) {
  assert.doesNotMatch(tree,/webview|mockruntime|provisional/i)
  if(platform==='ios') {
    assert.match(tree,/DomportPlayground/)
    const hits=tree.split('\n').filter(line=>line.includes("identifier: 'runtime.box'"))
    if(!hits.length) return null
    assert.equal(hits.length,1)
    const match=hits[0].match(/\{\{([\d.]+), ([\d.]+)\}, \{([\d.]+), ([\d.]+)\}\}/)
    assert.ok(match)
    const [x,y,width,height]=match.slice(1).map(n=>Math.round(+n*density))
    return {x,y,width,height}
  }
  assert.match(tree,/package="dev.domport.playground"/)
  const hits=tree.match(/<node [^>]+/g).filter(line=>line.includes('content-desc="Domport native panel"'))
  if(!hits.length) return null
  assert.equal(hits.length,1)
  const [x,y,r,b]=hits[0].match(/bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/).slice(1).map(Number)
  return {x,y,width:r-x,height:b-y}
}
