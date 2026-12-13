import assert from 'node:assert/strict'
import { spawnSync,execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { openSync,closeSync,mkdirSync,readFileSync,writeFileSync,readdirSync,lstatSync,cpSync,existsSync } from 'node:fs'
import { join,resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runtimeDigest } from '../../harness/android-runtime.mjs'
import { applicationId } from '../../e2e/full/devices/identity.mjs'

const root=fileURLToPath(new URL('../../../',import.meta.url))
const task=fileURLToPath(new URL('.',import.meta.url))
const tools=()=>resolve(process.env.ANDROID_HOME??process.env.ANDROID_SDK_ROOT,'build-tools','36.0.0')
export const digest=bytes=>createHash('sha256').update(bytes).digest('hex')
export const viewOnly=()=>({protocol:1,platform:'android',trials:[]})

// Copy only the SDK's source inputs. The observer belongs to the private
// benchmark process. Production AARs have neither the JNI method nor a way to
// obtain a document handle. Never copy installed artifacts or packaged SOs.
export function privateSDK(work) {
  const directory=join(work,'sdk/platforms/android')
  mkdirSync(directory,{recursive:true,mode:0o700})
  cpSync(join(root,'generated/extensions/android'),join(work,'sdk/generated/extensions/android'),{recursive:true})
  for(const part of ['host','runtime','extensions','text','images','scroll','editing','accessibility','remote','appsource','recovery']){
    for(const path of ['src/main/kotlin','src/main/AndroidManifest.xml','src/main/res','host.gradle.kts','sources.gradle','build.gradle.kts']){
      const source=join(root,'platforms/android',part,path)
      if(existsSync(source))cpSync(source,join(directory,part,path),{recursive:true,errorOnExist:true,force:false})
    }
  }
  const path=join(directory,'runtime/src/main/kotlin/dev/domport/NativeRuntime.kt')
  const source=readFileSync(path,'utf8')
  const anchor='    fun observeStartup('
  assert.equal(source.split(anchor).length,2)
  writeFileSync(path,source.replace(anchor,readFileSync(join(task,'Observation.kt.in'),'utf8')+'\n'+anchor))
}

function installAssets({assets,schedule,work,nonce,sha}) {
  const folder=join(work,'assets'),raw=join(work,'res','raw')
  for(const dir of [folder,raw,join(work,'libraries')])mkdirSync(dir,{recursive:true})
  const files=new Map()
  const put=(file,bytes)=>{
    const path=join(folder,file)
    mkdirSync(resolve(path,'..'),{recursive:true})
    writeFileSync(path,bytes,{mode:0o600,flag:'wx'})
    files.set(file,digest(bytes))
  }
  const copy=file=>{
    const path=join(assets,file),stat=lstatSync(path)
    assert(stat.isFile()&&stat.size>0&&stat.size<=64<<20,'Invalid private scene input')
    const bytes=readFileSync(path)
    put(file,bytes)
    return bytes
  }
  put('observe-fonts.js',readFileSync(join(task,'observe-fonts.js')))
  put('control.json',JSON.stringify({nonce,sha}))
  put('plan.json',JSON.stringify({...schedule,sha}))
  if(schedule.trials.length){
    const views=JSON.parse(copy('views.json'))
    if(schedule.calibration===true){
      const privateFile=join(assets,'calibration.json')
      assert.equal(lstatSync(privateFile).mode&0o077,0)
      const collectors=JSON.parse(copy('calibration.json'))
      for(const trial of schedule.trials){
        const phases=trial.scene==='streaming'?['after','before','first']:['after','before']
        const expressions=collectors[trial.key]
        assert.deepEqual(Object.keys(expressions).sort(),phases)
        for(const phase of phases)assert(typeof expressions[phase]==='string'&&expressions[phase].length>0)
      }
    }
    const names=new Set()
    for(const trial of schedule.trials) {
      assert.equal(views[trial.key].payloadSHA256,trial.payloadSHA256)
      assert.match(trial.payloadSHA256,/^[0-9a-f]{64}$/)
      assert.deepEqual(views[trial.key].view.viewport,schedule.viewport)
      if(trial.source==='local'){
        assert.match(trial.scene,/^[a-z0-9-]+$/)
        if(!names.has(trial.scene)){
          assert.equal(digest(copy('local/'+trial.scene+'.html')),trial.payloadSHA256)
          names.add(trial.scene)
        }
      }else assert.equal(trial.source,'web')
    }
    if(schedule.trials.some(t=>t.source==='web')){
      copy('web.json')
      writeFileSync(join(raw,'fixture_ca.pem'),copy('ca.pem'),{mode:0o600,flag:'wx'})
      // The dynamically installed root applies only to the loopback TLS peer.
      writeFileSync(join(work,'res','xml','network_security_config.xml'),
        readFileSync(join(task,'network_security_config.xml')),{flag:'wx'})
    }
    const blobs=join(assets,'blobs')
    if(readdirSync(assets).includes('blobs')){
      assert(lstatSync(blobs).isDirectory())
      for(const name of readdirSync(blobs)){
        assert.match(name,/^[a-f0-9]{64}$/)
        assert.equal(digest(copy('blobs/'+name)),name)
      }
    }
  }
  const xml=join(work,'res','xml','network_security_config.xml')
  if(!schedule.trials.some(t=>t.source==='web'))writeFileSync(xml,
    '<network-security-config><base-config cleartextTrafficPermitted="false"/></network-security-config>',{flag:'wx'})
  return files
}

export async function build({assets,schedule=viewOnly(),work,out,appId,sha,nonce}) {
  applicationId(appId)
  assert.match(appId,/^dev\.domport\.performance\./)
  assert.match(sha,/^[a-f0-9]{40}$/)
  assert.match(nonce,/^[a-f0-9]{64}$/)
  const probe=!schedule.trials.length
  privateSDK(work)
  mkdirSync(join(work,'res','xml'),{recursive:true})
  const files=installAssets({assets,schedule,work,nonce,sha})
  const log=openSync(join(out,probe?'android-viewport-build.log':'android-build.log'),'wx',0o600)
  const exec=(file,args)=>{
    const result=spawnSync(file,args,{cwd:root,timeout:3600000,env:{...process.env,DOMPORT_REMOTE_TEST_CA:'1',CARGO_BUILD_JOBS:process.env.CARGO_BUILD_JOBS||'1'},
      stdio:['ignore',log,log]})
    assert(!result.error&&result.status===0,'Check the Android release build log')
  }
  try {
    if(!probe)exec('bash',['platforms/android/runtime/build.sh','arm64-v8a',join(work,'libraries'),'release','performance-probe'])
    exec('platforms/android/gradlew',['-p',task,'--max-workers=1','--no-build-cache','--no-configuration-cache','--project-cache-dir',join(work,'project-cache'),
      '-PdomportProvisional','-PbenchRoot='+work,'-PbenchId='+appId,':assembleRelease'])
  } finally {closeSync(log)}
  const folder=join(work,'app-build','outputs','apk','release')
  const apks=readdirSync(folder).filter(n=>n.endsWith('.apk'))
  assert.equal(apks.length,1)
  const artifact=join(folder,apks[0])
  const tool=(bin,args)=>execFileSync(join(tools(),bin),args,{encoding:'utf8',timeout:60000})
  const manifest=tool('aapt2',['dump','badging',artifact])
  assert.equal(manifest.match(/^package: name='([^']+)'/m)?.[1],appId)
  assert.doesNotMatch(manifest,/application-debuggable/)
  const xml=tool('aapt2',['dump','xmltree','--file','AndroidManifest.xml',artifact])
  assert.match(xml,/E: profileable[\s\S]*android:shell[^\n]*=(?:true|0xffffffff)\s/)
  tool('apksigner',['verify',artifact])
  const list=execFileSync('unzip',['-Z1',artifact],{encoding:'utf8'}).trim().split(/\r?\n/)
  assert.equal(list.includes('assets/calibration.json'),schedule.calibration===true)
  const member=(path,maxBuffer)=>{
    assert.equal(list.filter(n=>n===path).length,1)
    return execFileSync('unzip',['-p',artifact,path],{maxBuffer,timeout:90000})
  }
  for(const [name,hash] of files)assert.equal(digest(member('assets/'+name,64<<20)),hash)
  const binary=digest(readFileSync(artifact))
  if(probe)return {artifact,binary}
  assert.match(manifest,/native-code: 'arm64-v8a'/)
  return {artifact,binary,archive:await runtimeDigest(artifact,'arm64-v8a')}
}
