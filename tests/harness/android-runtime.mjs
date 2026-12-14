import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'

// A debug Rust runtime can exceed execFileSync's output buffer on the x64
// runner. Consume the APK member as a stream and check the extractor exit
// code as well as the header. A truncated stream is never valid evidence.
export async function runtimeDigest(apk,abi,symbols=[]) {
  assert(Array.isArray(symbols) && symbols.length<=64,'Invalid symbol manifest')
  const missing=new Map()
  let overlap=0
  for(const name of symbols) {
    assert(typeof name==='string' && /^Java_[A-Za-z0-9_]{1,250}$/.test(name),'Invalid JNI name')
    const bytes=Buffer.from(name+'\0','ascii')
    missing.set(name,bytes)
    overlap=Math.max(overlap,bytes.length-1)
  }
  let tail=Buffer.alloc(0)
  const machine={ 'arm64-v8a':183, x86_64:62 }
  assert(Object.hasOwn(machine,abi),'Unexpected Android ABI')
  const path='lib/'+abi+'/libdomport_android.so'
  const members=execFileSync('unzip',['-Z1',apk],{encoding:'utf8',timeout:60000,maxBuffer:4<<20})
  assert.equal(members.split(/\r?\n/).filter(name=>name===path).length,1,'Expected exactly one runtime')
  const child=spawn('unzip',['-p',apk,path],{stdio:['ignore','pipe','inherit'],timeout:120000})
  const header=Buffer.alloc(64)
  let size=0
  const hash=createHash('sha256')
  const consume=async()=>{
    for await (const chunk of child.stdout) {
      if(size<header.length)chunk.copy(header,size)
      hash.update(chunk)
      // Names can straddle arbitrary chunks. Retain at most the longest
      // possible incomplete name, without keeping the input buffer alive.
      if(missing.size) {
        const block=tail.length ? Buffer.concat([tail,chunk]) : chunk
        for(const [name,bytes] of missing) if(block.includes(bytes)) missing.delete(name)
        tail=Buffer.from(block.subarray(-overlap))
      }
      size+=chunk.length
    }
  }
  const [[exit,signal]]=await Promise.all([once(child,'close'),consume()])
  assert.equal(signal,null,'Runtime extraction interrupted')
  assert.equal(exit,0,'Runtime extraction failed')
  assert(size>=header.length,'Truncated runtime')
  assert.equal(header.subarray(0,7).toString('hex'),'7f454c46020101','Expected little-endian ELF64')
  assert.equal(header.readUInt16LE(16),3,'Expected a shared library')
  assert.equal(header.readUInt16LE(18),machine[abi],'ELF does not match APK ABI')
  assert.equal(missing.size,0,'Missing JNI '+[...missing.keys()].join(', '))
  return hash.digest('hex')
}
