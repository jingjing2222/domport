import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { runtimeDigest } from './android-runtime.mjs'

async function fixture(t,abi,machine,change=x=>x) {
  const root=mkdtempSync(join(tmpdir(),'domport-elf-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const file='lib/'+abi+'/libdomport_android.so'
  mkdirSync(join(root,'lib',abi),{recursive:true})
  const bytes=Buffer.alloc(1024*1024,0x2e)
  Buffer.from('7f454c46020101','hex').copy(bytes)
  bytes.writeUInt16LE(3,16)
  bytes.writeUInt16LE(machine,18)
  const names=['Java_host_load','Java_host_release','Java_host_1next']
  names.forEach((name,i)=>bytes.write(name+'\x00',65536*(i+1)-5))
  const binary=change(bytes)
  writeFileSync(join(root,file),binary)
  const apk=join(root,'sample.apk')
  execFileSync('zip',['-q','-0',apk,file],{cwd:root})
  const sha256=createHash('sha256').update(binary).digest('hex')
  return {apk,names,sha256}
}

for(const [abi,machine] of [['arm64-v8a',183],['x86_64',62]]) {
  test('bounded APK runtime verification '+abi,async t=>{
    const {apk,names,sha256}=await fixture(t,abi,machine)
    assert.equal(await runtimeDigest(apk,abi),sha256)
    assert.equal(await runtimeDigest(apk,abi,names),sha256)
    for(const invalid of [['Java_host_loa'],['Java_missing'],[...names,'Java_absent']]) {
      await assert.rejects(runtimeDigest(apk,abi,invalid),/Missing JNI/)
    }
    await assert.rejects(runtimeDigest(apk,abi,['bad']),/Invalid JNI name/)
    await assert.rejects(runtimeDigest(apk,abi,Array(65).fill(names[0])),/Invalid symbol manifest/)
    await assert.rejects(runtimeDigest(apk,abi==='arm64-v8a'?'x86_64':'arm64-v8a'),/exactly one runtime/)
  })
}
test('runtime header and machine checks remain mandatory',async t=>{
  for(const [machine,change,expected] of [
    [62,b=>b,/ABI/],
    [183,b=>b.subarray(0,12),/Truncated/],
    [183,b=>{ b[0]=0;return b },/little-endian ELF64/]
  ]) {
    const {apk}=await fixture(t,'arm64-v8a',machine,change)
    await assert.rejects(runtimeDigest(apk,'arm64-v8a'),expected)
  }
})
