import assert from 'node:assert/strict'
import { spawnSync,execFileSync } from 'node:child_process'
import { openSync,closeSync,mkdirSync,readFileSync,writeFileSync,readdirSync } from 'node:fs'
import { join,resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runtimeDigest } from '../../harness/android-runtime.mjs'
import { digest } from '../assets.mjs'
import { applicationId } from '../../e2e/full/devices/identity.mjs'

const root=fileURLToPath(new URL('../../../',import.meta.url))
const task=fileURLToPath(new URL('.',import.meta.url))
const ndkTools=()=>resolve(process.env.ANDROID_HOME??process.env.ANDROID_SDK_ROOT,'build-tools','36.0.0')

export async function build({assets,out,appId,sha,nonce}) {
  applicationId(appId)
  assert.match(appId,/^dev\.domport\.startup\./)
  assert.match(sha,/^[a-f0-9]{40}$/)
  const work=resolve(assets,'..')
  assert.equal(assets,join(work,'assets'))
  const libraries=join(work,'libraries')
  const raw=join(work,'res','raw')
  for (const dir of [libraries,raw]) mkdirSync(dir,{recursive:true})
  const fixture=JSON.parse(readFileSync(join(assets,'server.json')))
  writeFileSync(join(raw,'fixture_ca.pem'),fixture.ca,{flag:'wx'})
  writeFileSync(join(assets,'control.json'),JSON.stringify({nonce,sha}),{mode:0o600,flag:'wx'})
  const log=openSync(join(out,'android-build.log'),'wx',0o600)
  const exec=(file,args)=>{
    const result=spawnSync(file,args,{cwd:root,timeout:3600000,env:{...process.env,DOMPORT_REMOTE_TEST_CA:'1'},
      stdio:['ignore',log,log]})
    assert(!result.error&&result.status===0,'Check the Android release build log')
  }
  try {
    exec('bash',['platforms/android/runtime/build.sh','arm64-v8a',libraries,'release','startup-probe'])
    exec('platforms/android/gradlew',['-p',task,'--max-workers=2','--project-cache-dir',join(work,'project-cache'),
      '-PdomportProvisional','-PbenchRoot='+work,'-PbenchId='+appId,':testReleaseUnitTest',':assembleRelease'])
  } finally {closeSync(log)}
  const folder=join(work,'app-build','outputs','apk','release')
  const apks=readdirSync(folder).filter(n=>n.endsWith('.apk'))
  assert.equal(apks.length,1)
  const artifact=join(folder,apks[0])
  const tool=(bin,args)=>execFileSync(join(ndkTools(),bin),args,{encoding:'utf8',timeout:60000})
  const manifest=tool('aapt2',['dump','badging',artifact])
  assert.match(manifest,/^package: name='([^']+)'/m)
  assert.equal(manifest.match(/^package: name='([^']+)'/m)[1],appId)
  assert.doesNotMatch(manifest,/application-debuggable/)
  assert.match(manifest,/native-code: 'arm64-v8a'/)
  const xml=tool('aapt2',['dump','xmltree','--file','AndroidManifest.xml',artifact])
  assert.match(xml,/E: profileable[\s\S]*android:shell[^\n]*=(?:true|0xffffffff)\s/)
  tool('apksigner',['verify',artifact])
  for(const name of readdirSync(assets)) {
    const actual=execFileSync('unzip',['-p',artifact,'assets/'+name],{maxBuffer:16<<20})
    assert(readFileSync(join(assets,name)).equals(actual),'Changed fixture asset '+name)
  }
  return {artifact,binary:digest(readFileSync(artifact)),archive:await runtimeDigest(artifact,'arm64-v8a')}
}
