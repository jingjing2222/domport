import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { generate } from '../store/generate.mjs'
import { entries } from './entry.mjs'

const cwd=fileURLToPath(new URL('../../../',import.meta.url))
function invoke(tool,args,timeout=90000) {
  const run=spawnSync(tool,args,{cwd,timeout,encoding:'utf8'})
  if (run.error) throw run.error
  return {code:run.status,signal:run.signal,output:run.stdout+run.stderr}
}
function ok(tool,args,timeout) {
  const result=invoke(tool,args,timeout)
  assert.equal(result.code,0,result.output)
  return result.output.trim()
}
export async function mobile(platform) {
  assert.ok(platform==='ios'||platform==='android')
  const {ANDROID_SERIAL:serial, DOMPORT_SIMULATOR:sim, CARGO_TARGET_DIR:output='target'}=process.env
  const adb=(...args)=>ok('adb',['-s',serial,...args])
  const android=platform==='android'
  let target
  if(android) {
    assert.match(serial??'',/^emulator-\d+$/)
    assert.equal(adb('shell','getprop','ro.kernel.qemu'),'1')
    const abi=adb('shell','getprop','ro.product.cpu.abi')
    target={'arm64-v8a':'aarch64-linux-android','x86_64':'x86_64-linux-android'}[abi]
    assert.ok(target)
    console.log(adb('shell','getprop','ro.build.fingerprint'))
  } else {
    assert.match(sim??'',/^[A-Fa-f0-9-]{36}$/)
    const devices=JSON.parse(ok('xcrun',['simctl','list','devices','booted','--json'])).devices
    const runtime=Object.keys(devices).find(key=>devices[key].some(device=>device.udid===sim))
    assert.match(runtime??'',/iOS/)
    console.log(runtime,sim)
    target='aarch64-apple-ios-sim'
  }
  ok('cargo',['build','--locked','-p','domport-runtime','--example','activation-probe','--target',target],1800000)
  const binary=resolve(cwd,output,target,'debug/examples/activation-probe')
  const root=mkdtempSync(join(tmpdir(),'domport-activation-'))
  const remote='/data/local/tmp/'+basename(root)
  let created=false
  try {
    await generate(root)
    await entries(join(root,'loader'))
    if(android) {
      adb('shell','mkdir',remote)
      created=true
      adb('push',root+'/.',binary,remote+'/')
      adb('shell','chmod','700',remote+'/activation-probe')
    }
    const start=(mode)=>android
      ?invoke('adb',['-s',serial,'shell',remote+'/activation-probe',remote,mode])
      :invoke('xcrun',['simctl','spawn',sim,binary,root,mode])
    const run=(mode,tag)=>{
      const result=start(mode)
      assert.equal(result.code,0,result.output)
      const line=result.output.split(/\r?\n/).find(line=>line.startsWith(tag+' '))
      assert.ok(line,result.output)
      console.log(platform,line)
      return JSON.parse(line.slice(tag.length+1))
    }
    const launches=run('loader','loader')
    assert.deepEqual(launches,[['block',2,1,2],['defer',2,1,2],['inline',2,1,2],['module',2,1,2],
      ['async',1,0,5],['pending',1,0,8],['written-error',2,1,2],['written-ok',1,0,10],
      ['inline-denied',1,0,0],['written-denied',1,0,0],['module-denied',1,0,0],
      ['bundled',2,1,1],['empty',1,1,0],['broken-stable',2,2,0]])
    const ordinary=run('normal','ordinary')
    const actions=ordinary.map(v=>v.action)
    for(const type of ['splash','closed','background','startupFailed','quarantined','promoted','superseded']) {
      assert.ok(actions.includes(type),type)
    }
    assert.deepEqual(ordinary.filter(v=>v.action==='promoted').map(v=>v.version),[4])
    for(const [op,reason,signal,marker] of [
      ['launch','SIGABRT',6,'candidate 3 before initialization'],
      ['confirmed','SIGKILL',9,'confirmed 3 before quarantine'],
    ]) {
      const result=start(op)
      console.log(platform,op,JSON.stringify(result))
      assert.ok(result.output.includes(marker),result.output)
      assert.ok(result.signal===reason || result.code===128+signal ||
        (result.code!==0 && result.output.includes(reason)),result.output)
    }
    const restart=run('restart','restart')
    assert.deepEqual(restart.slice(0,3).map(v=>[v.action,v.version]),
      [['candidate',3],['crashConfirmed',3],['quarantined',3]])
    assert.equal(restart.filter(v=>v.action==='stable'&&v.version===2).length,3)
  } finally {
    if(created) adb('shell','rm','-rf',remote)
    rmSync(root,{recursive:true,force:true})
  }
}
if(process.argv[1]===fileURLToPath(import.meta.url)) await mobile(process.argv[2])
