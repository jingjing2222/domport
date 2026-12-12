import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { closeSync, cpSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, dirname } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { names, typedValue } from '../../examples/frameworks/build.mjs'
import { runners, digest } from '../harness/evidence.mjs'
import { checkNative } from './checks.mjs'
import { save } from './references.mjs'

const root = fileURLToPath(new URL('../../',import.meta.url))
const pkg = 'dev.domport.frameworks'
const apk = 'examples/android/build/outputs/apk/debug/playground-debug.apk'

export async function android({out, stage, platform, sha}, referenceDirectory, fixtures, observations) {
  process.chdir(root)
  const { ANDROID_SERIAL:serial, RUNNER:runner = 'local-arm64' } = process.env
  const exec = (tool,...args) => execFileSync(tool, args, {timeout:90000, maxBuffer:32 << 20})
  const adb = (...args) => exec('adb','-s',serial,...args)
  const shell = (...args) => adb('shell',...args).toString().trim()
  const prop = key => shell('getprop', key)
  assert.match(serial ?? '', /^emulator-\d+$/)
  assert.equal(platform, 'android')
  assert(['integration','w13','candidate','main'].includes(stage))
  assert.equal(sha, exec('git','rev-parse','HEAD').toString().trim())
  assert.equal(exec('git','status','--porcelain','--untracked-files=no').length, 0)
  assert(isAbsolute(out))
  mkdirSync(dirname(out),{recursive:true})
  mkdirSync(out)
  const log = (file,data) => writeFileSync(join(out,file),data)
  const json = (file,data) => save(join(out,file),data)
  const xmlFile = '/data/local/tmp/domport-frameworks-' + process.pid + '.xml'
  let installed = false
  try {
    cpSync(referenceDirectory, join(out, 'references'), {recursive:true})
    assert.equal(prop('ro.kernel.qemu'), '1')
    assert.equal(prop('sys.boot_completed'), '1')
    const abi = prop('ro.product.cpu.abi')
    const osBuild = prop('ro.build.fingerprint')
    const screen = shell('wm','size')
    const density = shell('wm','density')
    const profile = runners.android.avdImages.find(pin => pin.fingerprint === osBuild &&
      pin.abi === abi && screen.endsWith(pin.screen) && density.endsWith(' ' + pin.dpi))
    assert(profile,'Unpinned emulator ' + [abi,osBuild,screen,density])
    const device = { serial, abi, osBuild, screen, density, model:profile.model, avd:prop('ro.boot.qemu.avd_name') }
    json('emulator.json',device)
    const fd = openSync(join(out,'gradle.log'),'wx')
    try {
      execFileSync('./gradlew',['--max-workers','2','-PdomportAbi='+abi,'-PdomportBuildSha='+sha,
        '-PdomportFrameworkFixtures='+join(out,'references/assets'),':playground:assembleDebug'],
        {cwd:'platforms/android',timeout:900000,stdio:['ignore',fd,fd]})
    } finally { closeSync(fd) }
    const apkSha256 = digest(readFileSync(apk))
    for (const name of names) {
      const bytes = exec('unzip','-p',apk,'assets/'+name+'.json')
      assert.equal(digest(bytes),fixtures[name].digest, 'APK asset ' + name)
    }
    if (shell('pm','list','packages',pkg).split(/\r?\n/).includes('package:'+pkg)) {
      assert.match(adb('uninstall',pkg).toString(), /Success/)
    }
    assert.match(adb('install','-t',apk).toString(), /Success/)
    installed = true
    const traces = {}
    const tap = ([x,y]) => shell('input','tap',String(x),String(y))
    async function observe(name,label) {
      const deadline = Date.now() + 30000
      let trace
      while (Date.now() < deadline) {
        const bytes = adb('exec-out','run-as',pkg,'cat','files/'+name+'.json').toString()
        if (bytes.startsWith('{')) {
          trace = JSON.parse(bytes)
          if (trace.phase === 'failed' || trace.phase === label) break
        }
        await delay(130)
      }
      const key = name + '-' + label
      if (trace) json(key + '.json',trace)
      assert.equal(trace?.phase, label, name + ' ' + JSON.stringify(trace?.events.at(-1)))
      assert.equal(trace.sha, sha)
      shell('uiautomator','dump',xmlFile)
      const xml = adb('exec-out','cat',xmlFile).toString()
      log(key + '.xml',xml)
      assert(xml.includes('package="' + pkg + '"') && !xml.includes('WebView'))
      const png = adb('exec-out','screencap','-p')
      assert.equal(png.readUInt32BE(),0x89504e47)
      log(key + '.png',png)
      if (label === 'closed') assert(!xml.includes('android.widget.EditText'))
      else assert(xml.includes('android.widget.EditText'))
      return trace
    }
    for (const name of names) {
      const started = shell('am','start','-W','-n',pkg+'/dev.domport.example.MainActivity','--es','fixture',name)
      log(name+'-launch.log',started)
      assert.match(started,/Status: ok/)
      if (name.endsWith('-hydrate')) {
        const server = await observe(name,'server')
        tap(server.records.at(-1).native.note.center)
        shell('input','text',typedValue)
      }
      let state = await observe(name,'count0')
      for (const label of ['count1','count2']) {
        tap(state.records.at(-1).native.action.center)
        state = await observe(name,label)
      }
      // Android may keep the IME open after a button tap. Dismiss it
      // using the system key before tapping the bottom host control.
      const keyboard = () => /\bmInputShown=true\b/.test(shell('dumpsys','input_method'))
      if (keyboard()) {
        shell('input','keyevent','KEYCODE_BACK')
        const deadline = Date.now() + 5000
        while (keyboard() && Date.now() < deadline) await delay(80)
        assert(!keyboard(), 'On-screen keyboard still covers disposal control')
        await delay(300)
      }
      tap(state.close)
      traces[name] = await observe(name,'closed')
      checkNative(traces[name],fixtures[name],observations)
      shell('am','force-stop',pkg)
    }
    json('observations.json', {sha,stage,platform,runner,device,apkSha256,traces,references:'references/references.json'})
    json('result.json',{sha,status:'PASS',evidence:'observations.json'})
  } catch(error) {
    if (installed) {
      try {
        const pid = shell('pidof',pkg)
        if (/^\d+$/.test(pid)) log('app.log',adb('logcat','-d','--pid',pid))
        log('failure.png',adb('exec-out','screencap','-p'))
      } catch {}
    }
    log('failure.log', String(error.stack ?? error))
    json('result.json', {sha,status:'FAIL',evidence:'failure.log'})
    throw error
  } finally {
    if (installed) {
      shell('am','force-stop',pkg)
      shell('rm','-f',xmlFile)
    }
  }
}
