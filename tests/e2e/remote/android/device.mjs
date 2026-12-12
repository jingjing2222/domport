import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import { runners } from '../../../harness/evidence.mjs'
import { wakeEmulator } from '../../../../examples/android/window.mjs'
import { withAndroidOrigin } from '../../../sites/wordpress/site.mjs'

export function emulator(serial = process.env.ANDROID_SERIAL) {
  assert.match(serial ?? '',/^emulator-\d+$/)
  const net = (...args) => execFileSync('adb',['-s',serial,...args],
    {timeout:15000,maxBuffer:16<<20,encoding:'utf8'}).trim()
  const shell = (...args) => net('shell',...args)
  const prop = key => shell('getprop',key)
  assert.equal(prop('ro.kernel.qemu'),'1')
  assert.equal(prop('sys.boot_completed'),'1')
  const abi = prop('ro.product.cpu.abi')
  const osBuild = prop('ro.build.fingerprint')
  const pin = runners.android.avdImages.find(row => row.fingerprint === osBuild &&
    shell('wm','size').endsWith(row.screen) && shell('wm','density').endsWith(' '+row.dpi))
  assert.ok(pin && ['arm64-v8a','x86_64'].includes(abi))

  // Keep stdin, replies, browser credentials and cookie values out of logs.
  // Device latency must never pause the loopback HTTP server.
  function exec(args,input) {
    return new Promise((resolve,reject) => {
      const child = execFile('adb',['-s',serial,...args],
        {encoding:'buffer',timeout:45000,maxBuffer:24<<20},
        (error,data) => error ? reject(new Error('Device command failed ' + args[0])) : resolve(data))
      child.stdin.on('error',() => {})
      child.stdin.end(input)
    })
  }
  const run = async (...args) => (await exec(args)).toString().trim()

  async function withInstall(apk,use,{pkg='dev.domport.sitechecks',
      activity='dev.domport.example.MainActivity',kind='native'}={}) {
    assert.match(pkg,/^dev\.domport\.[a-z]+$/)
    assert(!shell('pm','list','packages',pkg).split(/\r?\n/).includes('package:'+pkg),
      'The private test package already exists on this AVD')
    wakeEmulator(net)
    assert.match(await run('install','-t',apk),/Success/)
    const local = ['run-as',pkg]
    const stdin = async (name,data) => {
      assert.match(name,/^[a-z]+$/)
      await exec(['shell','-T',...local,'sh','-c',
        "'cat > files/"+name+".tmp && mv files/"+name+".tmp files/"+name+"'"],JSON.stringify(data))
    }
    let counter = 0
    async function command(op,request={}) {
      const id = ++counter
      await stdin('command',{...request,op,id})
      const deadline = performance.now()+25000
      do {
        const raw = await run('exec-out',...local,'cat','files/response')
        if (raw.startsWith('{')) {
          const reply = JSON.parse(raw)
          if (reply.id === id) {
            if (reply.error) throw new Error('Android '+op+' failed '+reply.error+' at '+reply.line)
            assert.equal(reply.kind,kind)
            assert.equal(reply.nativeClass,'dev.domport.DomportView')
            return reply
          }
        }
        await delay(30)
      } while (performance.now() < deadline)
      throw new Error('Timed out on Android '+op)
    }
    async function start(options={}) {
      await run('shell','am','force-stop',pkg)
      await run('shell',...local,'mkdir','-p','files')
      await run('shell',...local,'rm','-f','files/command','files/response','files/start')
      if (kind === 'rn') await stdin('start',options)
      const status = await run('shell','am','start','-W','-n',pkg+'/'+activity)
      assert.match(status,/Status: ok/)
      return command('hello')
    }
    async function tap(x,y) {
      assert(Number.isFinite(x) && Number.isFinite(y) && x>=0 && y>=0)
      await run('shell','input','tap',String(Math.round(x)),String(Math.round(y)))
    }
    const screenshot = () => exec(['exec-out','screencap','-p'])
    const reverse = (ports,action) => withAndroidOrigin(serial,ports,action)
    try {
      return await use({command,start,tap,screenshot,reverse,kind,platform:'android',device:pin.model,osBuild})
    } finally {
      await run('shell','am','force-stop',pkg)
      assert.match(await run('uninstall',pkg),/Success/)
    }
  }
  return {device:pin.model,osBuild,abi,withInstall}
}
