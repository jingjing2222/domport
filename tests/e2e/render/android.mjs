import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import { foreground, wakeEmulator } from '../../../examples/android/window.mjs'
import { digest, runners } from '../../harness/evidence.mjs'
import { cases, input, json, layouts, logged, point, probe, replaceOnce } from './files.mjs'

const { values: { out, sha, stage, platform } } = parseArgs({options:Object.fromEntries(
  ['out','sha','stage','platform'].map(key=>[key,{type:'string'}]))})
const serial = process.env.ANDROID_SERIAL
const pkg = 'dev.domport.playground'
const runner = process.env.RUNNER ?? 'local-arm64'
const exec = (cmd,...args) => execFileSync(cmd,args,{timeout:90000,maxBuffer:128<<20})
const adb = (...args) => exec('adb','-s',serial,...args)
const net = (...args) => adb(...args).toString().trim()
const shell = (...args) => net('shell',...args)
const prop = name => shell('getprop',name)
assert.equal(platform,'android')
assert.match(runner,/^[a-zA-Z0-9._-]+$/)
assert.match(serial ?? '',/^emulator-\d+$/)
assert.equal(prop('ro.kernel.qemu'),'1')
assert.equal(prop('sys.boot_completed'),'1')
assert.equal(sha, exec('git','rev-parse','HEAD').toString().trim())
assert.equal(exec('git','status','--porcelain','--untracked-files=no').toString(),'')
const abi = prop('ro.product.cpu.abi')
const osBuild = prop('ro.build.fingerprint')
const screen = shell('wm','size')
const density = shell('wm','density')
const pin = runners.android.avdImages.find(p => p.abi === abi && p.fingerprint === osBuild &&
  screen.endsWith(p.screen) && density.endsWith(' '+p.dpi))
assert.ok(pin,'Android device does not match the frozen runner')
const device = pin.model
mkdirSync(out)
const save = (name,data) => writeFileSync(join(out,name),data)
const work = mkdtempSync(join(tmpdir(),'domport-render-'))
const dump = '/data/local/tmp/domport-render-'+process.pid+'.xml'
const apk = join(work,'examples/android/build/outputs/apk/debug/playground-debug.apk')
const present = () => shell('pm','list','packages',pkg).split(/\r?\n/).includes('package:'+pkg)
const uninstall = () => {
  if (present()) assert.match(net('uninstall',pkg),/Success/)
  assert.equal(present(),false)
}

// Read-only copies of the buffers delivered to the Android View decoder.
// The build is private, clean, and never uses a replay application.
function build() {
  const paths = exec('git','ls-files','-z','Cargo.toml','Cargo.lock','crates','contracts','tests',
    'generated','platforms/android','examples/android','examples/web').toString().split('\0')
  for (const path of paths.filter(Boolean)) {
    mkdirSync(dirname(join(work,path)),{recursive:true})
    copyFileSync(path,join(work,path))
  }
  const file = join(work,'platforms/android/runtime/src/main/kotlin/dev/domport/NativeRuntime.kt')
  // Snapshot the direct bytes while the document thread still owns the JNI
  // lease. The UI callback writes the owned copy after a successful commit.
  const length = 'val length = bytes.capacity()'
  replaceOnce(file,length, length + `
        val bytesObserved = ByteArray(length)
        bytes.asReadOnlyBuffer().get(bytesObserved)`)
  const apply = 'applied = host.applyBatch(prepared.first, prepared.second)'
  replaceOnce(file,apply, apply + `
                    val packet = java.io.File(host.context.filesDir, "mount-" + generation + "-" + host.revision + ".bin")
                    check(packet.createNewFile())
                    packet.writeBytes(bytesObserved)`)
  logged(join(out,'gradle.log'),'./gradlew',['--max-workers','2','-PdomportAbi='+abi,
    '-PdomportBuildSha='+sha,':playground:assembleDebug'],join(work,'platforms/android'))
  const lib = exec('unzip','-p',apk,'lib/'+abi+'/libdomport_android.so')
  assert.equal(lib.readUInt32BE(),0x7f454c46)
  const symbols = ['create','load','width','flush','ack','release','click','close']
    .map(name=>'Java_dev_domport_SurfaceNative_'+name)
  for (const symbol of symbols) assert.ok(lib.includes(symbol+'\0'),'Missing JNI '+symbol)
  save('jni-symbols.txt',symbols.join('\n')+'\n')
  return { runtime:digest(lib), apk:digest(readFileSync(apk)) }
}

async function run({name,filename}, built) {
  const key = name+'-'
  uninstall()
  assert.match(net('install','-t',apk),/Success/)
  const installed = shell('pm','path',pkg)
  assert.match(installed,/^package:\/data\/app\/[^\n]+\/base\.apk$/)
  const apkBytes = adb('exec-out','cat',installed.slice(8))
  assert.equal(digest(apkBytes),built.apk,'Installed APK mismatch')
  const bytes = exec('unzip','-p',apk,'assets/'+filename)
  assert.ok(bytes.equals(input(name)), 'APK fixture differs from source')
  save(filename,bytes)
  wakeEmulator(net)
  const launch = shell('am','start','-W','-n',pkg+'/dev.domport.example.MainActivity',
    '--ez','capture','true','--ez','variant',String(name==='variant'),'--es','runner',runner,
    '--es','avdProfile', "'" + device + "'")
  assert.match(launch,/Status: ok/)
  save(key+'launch.txt',launch)
  async function until(type) {
    const deadline = performance.now()+45000
    let rows = []
    while (performance.now()<deadline) {
      const raw = net('exec-out','run-as',pkg,'cat','files/runtime.jsonl')
      if (raw.startsWith('{') && raw.endsWith('}')) {
        rows = raw.split('\n').map(line=>JSON.parse(line))
        json(join(out,key+'trace.json'),rows)
        assert.ok(!rows.some(e=>e.type==='error'),'Runtime error in '+name)
        if (rows.some(e=>e.type===type)) return rows
      }
      await delay(120)
    }
    throw Error('Missing '+type+' after '+rows.map(e=>e.type).join(','))
  }
  async function capture(step) {
    const tree = await foreground(net,pkg,dump,save,key+step)
    assert.doesNotMatch(tree,/WebView/)
    save(key+step+'.png',adb('exec-out','screencap','-p'))
    return tree
  }
  function tap(tree, pattern, offset) {
    const hits = tree.match(/<node [^>]+/g).filter(row=>pattern.test(row))
    assert.equal(hits.length,1,'Missing or duplicate control '+pattern)
    const [x,y,r,b] = hits[0].match(/bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/).slice(1).map(Number)
    const hit = offset ? [x+offset[0],y+offset[1]] : [(x+r)/2,(y+b)/2]
    shell('input','tap',...hit.map(value=>String(Math.round(value))))
  }
  const first = await until('initial-idle')
  const scale = first.find(row=>row.type==='render-first').data.density
  tap(await capture('first'),/content-desc="Domport native panel"/,[point.x*scale,point.y*scale])
  await until('render-idle')
  tap(await capture('updated'),/text="Reload"/i)
  await until('reload-idle')
  await until('stale-input')
  tap(await capture('reloaded'),/text="Dispose"/i)
  await until('execution-complete')
  await capture('disposed')
  for(const [step,generation,revision] of layouts) {
    save(key+step+'.bin',adb('exec-out','run-as',pkg,'cat','files/mount-'+generation+'-'+revision+'.bin'))
  }
  uninstall()
  return {name,clean:true,removed:true,sha256:digest(bytes),installed:digest(apkBytes)}
}

let active = false
try {
  const built = build()
  probe(out,'android')
  active = true
  const installs = []
  for (const item of cases) installs.push(await run(item,built))
  json(join(out,'observations.json'),{platform,sha,stage,runner,device,abi,osBuild,screen,density,...built,installs})
  json(join(out,'result.json'),{sha,status:'PASS',evidence:'observations.json'})
} finally {
  try {
    if (active) {
      shell('rm','-f',dump)
      uninstall()
    }
  } finally { rmSync(work,{recursive:true,force:true}) }
}
