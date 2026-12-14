import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { androidImage, runners } from '../harness/evidence.mjs'

const cmd=(exe,...args)=>execFileSync(exe,args,{encoding:'utf8',timeout:90000,maxBuffer:16<<20}).trim()
export function target({platform,stage,physical=false,serial,sim}) {
  const adb=(...args)=>cmd('adb','-s',serial,...args)
  if(platform==='ios'){
    assert(sim,'Set DOMPORT_SIMULATOR to a booted dedicated simulator')
    const devices=JSON.parse(cmd('xcrun','simctl','list','devices','booted','-j')).devices
    const runtimes=JSON.parse(cmd('xcrun','simctl','list','runtimes','-j')).runtimes
    const pin=runners.ios.simulator
    const runtime=runtimes.find(r=>r.version===pin.os&&r.buildversion===pin.build&&r.name.startsWith('iOS '))
    const device=devices[runtime?.identifier]?.find(d=>d.udid===sim)
    assert.equal(device?.deviceTypeIdentifier,'com.apple.CoreSimulator.SimDeviceType.'+pin.model.replaceAll(' ','-'))
    return {device:pin.model,osBuild:pin.build,target:'aarch64-apple-ios-sim',arch:'aarch64'}
  }
  assert(serial&&/^emulator-\d+$/.test(serial)!==physical,'Select the requested Android device class')
  const prop=key=>adb('shell','getprop',key)
  assert.equal(prop('sys.boot_completed'),'1')
  const abi=prop('ro.product.cpu.abi'),osBuild=prop('ro.build.fingerprint')
  const screen=adb('shell','wm','size'),density=adb('shell','wm','density')
  if(physical) {
    const pin=runners.android.physical
    assert.notEqual(prop('ro.kernel.qemu'),'1')
    assert.equal(prop('ro.product.model'),pin.model)
    assert.equal(osBuild,pin.fingerprint)
    assert.equal(abi,pin.abi)
    assert(screen.endsWith(pin.screen)&&density.endsWith(' '+pin.overrideDpi))
    return {device:pin.model,osBuild,target:'aarch64-linux-android',arch:'aarch64'}
  }
  assert.equal(prop('ro.kernel.qemu'),'1')
  const image=androidImage({stage,abi,osBuild,screen,density})
  const arch=abi==='arm64-v8a'?'aarch64':'x86_64'
  return {device:image.model,osBuild,target:arch+'-linux-android',arch}
}
