import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { withServer } from './server.mjs'

const { ANDROID_SERIAL: serial, DOMPORT_SIMULATOR: simulator, CARGO_TARGET_DIR: output='target' } = process.env
assert.match(serial ?? '', /^emulator-\d+$/)
assert.match(simulator ?? '', /^[A-Fa-f0-9-]{36}$/)
const cwd = fileURLToPath(new URL('../../../', import.meta.url))
const execute = promisify(execFile)
async function command(name, args, timeout=90000) {
  const {stdout,stderr}=await execute(name,args,{cwd,encoding:'utf8',timeout,maxBuffer:4*1024*1024})
  if (stderr) process.stderr.write(stderr)
  return stdout.trim()
}
const adb = (...args) => command('adb',['-s',serial,...args])
const sim = (...args) => command('xcrun',['simctl',...args])
const devices = JSON.parse(await sim('list','devices','booted','--json')).devices
const runtime = Object.keys(devices).find(key=>devices[key].some(device=>device.udid===simulator))
assert.match(runtime ?? '', /iOS/)
assert.equal(await adb('shell','getprop','ro.product.cpu.abi'),'arm64-v8a')
console.log(runtime,await adb('shell','getprop','ro.build.fingerprint'))
await command('cargo',['build','--locked','-p','domport-runtime','--example','update-probe',
  '--target','aarch64-apple-ios-sim','--target','aarch64-linux-android'],1800000)
const binary = target => resolve(cwd,output,target,'debug/examples/update-probe')
const tmp = await mkdtemp(join(tmpdir(),'domport-update-'))
const directory = join(tmp,'public')
const remote = '/data/local/tmp/'+basename(tmp)
try {
  await mkdir(directory)
  await withServer(directory, async ({port,control,one,two})=>{
    const tcp='tcp:'+port
    await adb('shell','mkdir',remote)
    try {
      await adb('push',directory,binary('aarch64-linux-android'),remote+'/')
      await adb('shell','chmod','700',remote+'/update-probe')
      await adb('reverse','--no-rebind',tcp,tcp)
      const results=[]
      try {
        for (const platform of ['android','ios']) {
          control('disconnect')
          const raw = platform==='android'
            ? await adb('shell',remote+'/update-probe',remote+'/public')
            : await sim('spawn',simulator,binary('aarch64-apple-ios-sim'),directory)
          const result=raw.split(/\r?\n/).find(line=>line.startsWith(platform+' update '))
          assert.ok(result,raw)
          const columns=result.split(' ')
          assert.deepEqual(columns.slice(2,5),[one,two,'32768'])
          assert.ok(Number(columns[5])>270000)
          const requests=control('stats')
          assert.deepEqual(requests.map(e=>e.kind),['channel','package','channel','package','channel'])
          assert.equal(requests[3].status,206)
          assert.equal(requests[3].range,'bytes=32768-')
          assert.equal(requests[3].ifRange,'"'+two+'"')
          assert.equal(requests[4].status,304)
          results.push(columns.slice(2))
          console.log(result,JSON.stringify(requests))
        }
      } finally { await adb('reverse','--remove',tcp) }
      assert.deepEqual(results[0],results[1])
    } finally { await adb('shell','rm','-rf',remote) }
  })
} finally { await rm(tmp,{recursive:true,force:true}) }
