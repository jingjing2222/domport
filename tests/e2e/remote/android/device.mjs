import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { mailbox } from './mailbox.mjs'
import { androidImage } from '../../../harness/evidence.mjs'
import { wakeEmulator } from '../../../../examples/android/window.mjs'
import { withAndroidOrigin } from '../../../sites/wordpress/site.mjs'

export function emulator(stage='local',serial = process.env.ANDROID_SERIAL) {
  assert.match(serial ?? '',/^emulator-\d+$/)
  const net = (...args) => execFileSync('adb',['-s',serial,...args],
    {timeout:15000,maxBuffer:16<<20,encoding:'utf8'}).trim()
  const shell = (...args) => net('shell',...args)
  const prop = key => shell('getprop',key)
  assert.equal(prop('ro.kernel.qemu'),'1')
  assert.equal(prop('sys.boot_completed'),'1')
  const abi = prop('ro.product.cpu.abi')
  const osBuild = prop('ro.build.fingerprint')
  const pin = androidImage({stage,abi,osBuild,screen:shell('wm','size'),density:shell('wm','density')})
  const smoke = pin.smoke === true

  // Keep stdin, replies, browser credentials and cookie values out of logs.
  // Device latency must never pause the loopback HTTP server.
  function exec(args,input,timeout = 45000) {
    return new Promise((resolve,reject) => {
      const child = execFile('adb',['-s',serial,...args],
        {encoding:'buffer',timeout,maxBuffer:24<<20},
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
      const clear = name === 'command' ? 'rm -f files/response files/progress && ' : ''
      await exec(['shell','-T',...local,'sh','-c',
        "'cat > files/"+name+".tmp && "+clear+"mv files/"+name+".tmp files/"+name+"'"],JSON.stringify(data),25000)
    }
    // adb shell -T propagates the remote exit status. Only a missing file
    // means pending. Permission, process and read errors must not look idle.
    const read = async (name, timeout) => (await exec(['shell','-T',...local,'sh','-c',
      "'if test -f files/"+name+"; then cat files/"+name+"; fi'"],undefined,Math.max(1,timeout))).toString().trim()
    const command = mailbox({kind, publish: data => stdin('command',data),
      read: ms => read('response',ms), progress: () => read('progress',2000)})
    async function start(options={}) {
      await run('shell','am','force-stop',pkg)
      await run('shell',...local,'mkdir','-p','files')
      await run('shell',...local,'rm','-f','files/command','files/response','files/start','files/progress')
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
      return await use({command,start,tap,screenshot,reverse,kind,platform:'android',smoke,device:pin.model,osBuild})
    } finally {
      await run('shell','am','force-stop',pkg)
      assert.match(await run('uninstall',pkg),/Success/)
    }
  }
  return {smoke,device:pin.model,osBuild,abi,withInstall}
}
