import assert from 'node:assert/strict'
import { verify } from './verify.mjs'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import { fileURLToPath } from 'node:url'

process.chdir(fileURLToPath(new URL('../../../',import.meta.url)))
const {values: {out, sha, stage, platform}} = parseArgs({options: Object.fromEntries(
  ['out','sha','stage','platform','base','head'].map(k => [k,{type:'string'}]))})
const exec = (name, args, options = {}) => execFileSync(name, args, {
  encoding:'utf8', timeout:120000, maxBuffer:32<<20, ...options
})
assert.equal(sha,exec('git',['rev-parse','HEAD']).trim())
assert.equal(platform,'android')
assert(isAbsolute(out) && !existsSync(out))
mkdirSync(dirname(out),{recursive:true})
mkdirSync(out)
const scratch = mkdtempSync(join(tmpdir(),'domport-provider-'))
const save = (name, data) => writeFileSync(join(out,name),data)
const json = (name, value) => save(name,JSON.stringify(value,null,2)+'\n')
const pkg = 'dev.domport.extensiontests'
const serial = process.env.ANDROID_SERIAL
const adb = (...args) => exec('adb',['-s',serial,...args]).trim()
const apk = 'platforms/android/extensionTests/app/build/outputs/apk/debug/app-debug.apk'
const aar = 'platforms/android/host/build/outputs/aar/domport-android-release.aar'
const hash = name => createHash('sha256').update(readFileSync(name)).digest('hex')
let installed = false
try {
  assert.match(serial ?? '',/^emulator-\d+$/)
  assert.equal(adb('shell','getprop','ro.kernel.qemu'),'1')
  const osBuild = adb('shell','getprop','ro.build.fingerprint')
  const abi=adb('shell','getprop','ro.product.cpu.abi')
  assert(['arm64-v8a','x86_64'].includes(abi))
  const screen=adb('shell','wm','size'), density=adb('shell','wm','density')
  const pins=JSON.parse(readFileSync('contracts/matrix/runners.json')).android.avdImages
  const profile=pins.find(p=>p.fingerprint===osBuild && screen.endsWith(p.screen) && density.endsWith(' '+p.dpi))
  assert(profile,'Expected frozen AVD image, screen and density')
  const runner=process.env.RUNNER ?? 'local-arm64'
  assert.match(runner,/^[a-zA-Z0-9_.-]+$/)
  const device=profile.model, model=adb('shell','getprop','ro.product.model')
  save('gradle.log',exec('./gradlew',['-p','extensionTests','--max-workers','2','-PdomportBuildSha='+sha,'-PdomportAbi='+abi,
    '-PtestedSha='+sha,':app:assembleDebug',':domport-android:assembleRelease'],
    {cwd:'platforms/android',timeout:900000}))
  const jar = join(scratch,'classes.jar')
  writeFileSync(jar,exec('unzip',['-p',aar,'classes.jar'],{encoding:'buffer'}))
  const inventory = exec('jar',['tf',jar])
  save('release-classes.txt',inventory)
  assert.match(inventory,/extensions\/AndroidHaptics\.class/)
  assert.doesNotMatch(inventory,/AndroidTestProbe|FeedbackChecks/)
  for(const name of ['app.js','domport.requires.json']){
    const packed=exec('unzip',['-p',apk,'assets/'+name],{encoding:'buffer'})
    assert.deepEqual(packed,readFileSync('examples/web/assets/extensions/'+name))
    save(name,packed)
  }
  const binary=exec('unzip',['-p',apk,'lib/'+abi+'/libdomport_android.so'],{encoding:'buffer',maxBuffer:128<<20})
  assert.equal(binary.subarray(0,4).toString('hex'),'7f454c46')
  json('native.json',{abi,osBuild,model,screen,density,sha256:createHash('sha256').update(binary).digest('hex')})
  const installedBefore = adb('shell','pm','list','packages',pkg).split(/\r?\n/)
  if (installedBefore.includes('package:'+pkg)) assert.match(adb('uninstall',pkg),/Success/)
  assert.match(adb('install','-t',apk),/Success/)
  installed = true
  save('launch.txt',adb('shell','am','start','-W','-n',pkg+'/.ProviderTest'))
  const deadline = Date.now()+45000
  let raw
  while (Date.now()<deadline) {
    raw=adb('exec-out','run-as',pkg,'cat','files/record.json')
    if (raw.startsWith('{')) break
    await delay(100)
  }
  assert(raw?.startsWith('{'),'no device record')
  const record = JSON.parse(raw)
  json('device.json',record)
  assert.equal(record.failure,undefined)
  assert.equal(record.sha,sha)
  assert.equal(record.osBuild,osBuild)
  assert.equal(record.physicalObservation,'NOT RUN')
  const {calls,replies,registered} = record
  const names=['domport.android.probe','domport.haptics']
  assert.deepEqual(registered.map(m=>m.capability).sort(),names)
  assert(registered.every(m=>m.testOnly===(m.capability===names[0])))
  assert.equal(record.androidProbes,2)
  assert.equal(record.detachedInvoked,false)
  assert.equal(record.cancelledInPolicyDelivered,false)
  assert.deepEqual(replies.map(r=>r.id),[1,2,3,4,5,6,7,8,11,12,14])
  assert.deepEqual(replies.slice(2).map(r=>r.outcome),['android','unsupported','incompatible',
    'domport.invalid_arguments','policy','permission','permission','policy','android'])
  assert.equal(calls.length,4)
  for(const [i,c] of calls.entries()){
    assert.equal(c.api,'View.performHapticFeedback')
    assert.equal(c.event,record.sdk>=34 ? 26 : 4)
    assert.equal(c.invoked,i<2)
    if(i<2){
      assert.equal(typeof c.returned,'boolean')
      assert.equal(c.outcome,c.returned?'ok':'haptics.not_performed')
      assert.equal(c.outcome,replies[i].outcome)
    } else {
      assert.equal(c.returned,null)
      assert.equal(c.outcome,i===2?'permission':'policy')
    }
    if(i) assert(BigInt(c.monotonicNs)>BigInt(calls[i-1].monotonicNs))
  }
  assert.deepEqual(record.controlledClassifications,['permission','policy','unsupported','permission',
    'unsupported','haptics.execution','haptics.not_performed','ok'])
  // Feed the APK's registered contract IDs to the P00 HostDouble, not a second
  // hand-maintained registration table.
  const cargo=exec('cargo',['build','--locked','-p','domport-core','--features','test-ports',
    '--message-format=json'],{timeout:900000})
  const core=cargo.trim().split('\n').map(line=>JSON.parse(line))
    .find(row=>row.reason==='compiler-artifact' && row.target.name==='domport_core')
  const library=core.filenames.find(n=>n.endsWith('.rlib'))
  const probe=join(scratch,'registrations')
  exec('rustc',['--edition=2024','platforms/android/extensionTests/registration.rs','--extern',
    'domport_core='+library,'-L','dependency='+join(dirname(library),'deps'),'-o',probe])
  save('contract.log',exec(probe,registered.map(m=>[m.capability,m.major,m.minor,m.method,m.scope].join('/'))))
  save('extension.log',adb('shell','am','start','-W','-n',pkg+'/.IntegratedTest',
    '--es','runner',runner,'--es','avdProfile',"'"+device+"'"))
  const end=Date.now()+60000
  let trace
  while(Date.now()<end){
    const value=adb('exec-out','run-as',pkg,'cat','files/runtime.json')
    if(value.startsWith('[')){trace=JSON.parse(value);break}
    await delay(150)
  }
  assert(trace,'Missing Android extension trace')
  json('extension-trace.json',trace)
  assert.equal(trace.at(-1).data.error,null)
  verify(trace,{sha,stage,platform,runner,out,device,osBuild,model,sdk:record.sdk})
  console.log('JNI and generated Kotlin provider',trace.length,'observations')
  json('observations.json',{sha,stage,platform,osBuild,apk:hash(apk),release:hash(aar),
    evidence:['device.json','contract.log','gradle.log','launch.txt','release-classes.txt','proof.json','native.json']})
  json('result.json',{sha,status:'PASS',evidence:'observations.json'})
  console.log('Android generated registry and P00 registration passed',calls.slice(0,2).map(c=>c.returned))
} catch(error) {
  save('failure.log',String(error.stack??error))
  json('result.json',{sha,status:'FAIL',evidence:'failure.log'})
  throw error
} finally {
  if (installed) adb('uninstall',pkg)
  rmSync(scratch,{recursive:true,force:true})
}
