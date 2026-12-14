import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { runtimeDigest } from '../harness/android-runtime.mjs'

test('verify the complete runtime past 32 MiB and reject a mismatched ABI',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'domport-elf-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const member=abi=>'lib/'+abi+'/libdomport_android.so'
  const files=[]
  const header=Buffer.alloc(64)
  header.write('7f454c46020101',0,'hex')
  header.writeUInt16LE(3,16)
  header.writeUInt16LE(62,18)
  for(const abi of ['x86_64','arm64-v8a']){
    mkdirSync(join(dir,'lib',abi),{recursive:true})
    files.push(member(abi))
    writeFileSync(join(dir,member(abi)),header)
  }
  const chunk=Buffer.alloc(1<<20,0x54)
  const hash=createHash('sha256').update(header)
  for(let i=0;i<33;i++){
    writeFileSync(join(dir,member('x86_64')),chunk,{flag:'a'})
    hash.update(chunk)
  }
  const apk=join(dir,'bundle.apk')
  execFileSync('zip',['-q',apk,...files],{cwd:dir})
  assert.equal(await runtimeDigest(apk,'x86_64'),hash.digest('hex'))
  await assert.rejects(runtimeDigest(apk,'arm64-v8a'),/ABI/)
  await assert.rejects(runtimeDigest(apk,'../arm64-v8a'),/ABI/)
})
