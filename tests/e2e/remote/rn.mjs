import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, closeSync, copyFileSync, mkdirSync, openSync, readFileSync,
  symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { extractFrameworks } from '../../../examples/rn/ios/artifacts.mjs'
import { runtimeDigest } from '../../harness/android-runtime.mjs'
import { patch } from './stage.mjs'

export const rnOptions = {pkg:'dev.domport.rnsites',kind:'rn',activity:'dev.domport.example.DocumentActivity'}
const digest = bytes => createHash('sha256').update(bytes).digest('hex')

// Only the URL enters the existing Metro bundle. Profiles, trust anchors and
// observations stay in the application sandbox owned by the native host.
function androidHost(project) {
  const caller = join(project,'examples/rn/android/application/src/main/java/dev/domport/example')
  const file = join(caller,'DocumentActivity.kt')
  const manager = join(project,'packages/react-native/android/src/main/kotlin/dev/domport/rn/DomportPackage.kt')
  copyFileSync(new URL('android/RemoteControl.kt',import.meta.url),join(caller,'RemoteControl.kt'))
  patch(file,'assets.open("input.json").bufferedReader().use { it.readText() }',
    `JSONObject().put("kind","url").put("url",
                  JSONObject(File(this@DocumentActivity.filesDir,"start").readText()).getString("url")).toString()`)
  const attached = '    override fun lifecycle(view: DomportView'
  patch(file,'        }\n    }\n\n'+attached,`        }.also { runtime = it }
    }

    private lateinit var runtime: NativeRuntime
    private lateinit var remote: RemoteControl
    override fun attached(view: DomportView, layoutCount: () -> Int) {
        if (::remote.isInitialized) remote.stop()
        remote = RemoteControl(view,runtime,"rn",layoutCount)
        remote.configure(JSONObject(File(view.context.filesDir,"start").readText()))
        remote.listen()
    }

`+attached)
  patch(manager,'interface DomportServices {','interface DomportServices {\n    fun attached(view: DomportView, layoutCount: () -> Int) {}')
  const measure = '    private fun layOutDocument() {'
  patch(manager,measure,'    private var layoutPasses = 0\n'+measure+'\n        layoutPasses++')
  const registered = '        document.onError = { emit("error", code = it.code) }'
  patch(manager,registered,registered+'\n        services.attached(document) { layoutPasses }')
}

function iosHost(project) {
  const caller = join(project,'examples/rn/ios')
  const file = join(caller,'Evidence.swift')
  const manager = join(project,'packages/react-native/ios/DomportDocument.swift')
  patch(join(caller,'AppDelegate.m'),`  NSURL *input = [NSBundle.mainBundle URLForResource:@"input" withExtension:@"json"];
  NSString *source = [NSString stringWithContentsOfURL:input encoding:NSUTF8StringEncoding error:NULL];`,
    `  NSURL *input = [[[NSFileManager defaultManager] URLsForDirectory:NSDocumentDirectory
                                           inDomains:NSUserDomainMask].firstObject URLByAppendingPathComponent:@"start"];
  NSDictionary *settings = [NSJSONSerialization JSONObjectWithData:[NSData dataWithContentsOfURL:input]
                                                            options:0 error:NULL];
  NSDictionary *request = @{@"kind":@"url", @"url":settings[@"url"]};
  NSString *source = [[NSString alloc] initWithData:[NSJSONSerialization dataWithJSONObject:request
                                                                                 options:0 error:NULL]
                                         encoding:NSUTF8StringEncoding];`)
  const attach = '        provider.attached(document, runtime: runtime)\n'
  patch(manager,attach,'')
  patch(manager,'        return document\n    }',attach+'        return document\n    }')
  patch(file,'    private var retiring:', '    private var observer: RemoteControl?\n    private var retiring:')
  const marker = '        retiring[host.surfaceId] = document'
  patch(file,marker,marker+`
        let control = RemoteControl(host:host,runtime:document,kind:"rn")
        observer = control
        let bytes = try! Data(contentsOf: URL.documentsDirectory.appendingPathComponent("start"))
        try! control.configure(JSONSerialization.jsonObject(with:bytes) as! RemoteControl.Object)
        control.listen()`)
  appendFileSync(file,'\n'+readFileSync(new URL('ios/RemoteControl.swift',import.meta.url),'utf8')
    .replace('import Domport\n',''))
}

function ruby() {
  const candidates = [process.env.DOMPORT_RUBY,'ruby']
  try { candidates.push(join(execFileSync('mise',['where','ruby@3.3.0'],{encoding:'utf8'}).trim(),'bin/ruby')) } catch {}
  for (const path of candidates.filter(Boolean)) {
    try {
      if (execFileSync(path,['-rxcodeproj','-e','print Xcodeproj::VERSION'],
        {encoding:'utf8',stdio:['ignore','pipe','ignore']}) === '1.28.1') return path
    } catch {}
  }
  throw new Error('Expected xcodeproj 1.28.1')
}

export async function buildRN({project,work,sha},out,platform,abi) {
  const fd = openSync(join(out,platform+'-rn-build.log'),'w')
  const run = (tool,args,cwd=project) => execFileSync(tool,args,
    {cwd,env:{...process.env,DOMPORT_REMOTE_TEST_CA:'1'},stdio:['ignore',fd,fd],timeout:1200000})
  const rn = join(work,'rn')
  const assets = join(rn,'assets')
  const build = join(rn,'build')
  const name = platform === 'android' ? 'index.android.bundle' : 'main.jsbundle'
  const bundle = join(assets,name)
  let app
  let compiled
  try {
    mkdirSync(assets,{recursive:true})
    writeFileSync(join(assets,'input.json'),'{}')
    run(process.execPath,['examples/rn/bundle.mjs',platform,bundle],process.cwd())
    if (platform === 'android') {
      androidHost(project)
      run('platforms/android/gradlew',['--max-workers','2','-p','examples/rn/android',
        '-PdomportAbi='+abi,'-PdomportPackage='+rnOptions.pkg,'-PdomportRemoteTestCA',
        '-PdomportAssets='+assets,'-PdomportRNOut='+build,'-PdomportBuildSha='+sha,':application:assembleRelease'])
      app = join(build,'application/outputs/apk/release/application-release.apk')
      const hash = await runtimeDigest(app,abi,['Java_dev_domport_RemoteNative_observe'])
      writeFileSync(join(out,'android-rn-runtime.sha256'),hash+'\n')
      compiled = execFileSync('unzip',['-p',app,'assets/'+name],{maxBuffer:20<<20})
    } else {
      assert.equal(platform,'ios')
      iosHost(project)
      const {frameworks} = extractFrameworks(rn)
      const framework = join(project,'platforms/ios/Runtime/DomportCore.xcframework')
      symlinkSync(framework,join(rn,'DomportCore.xcframework'),'dir')
      run(ruby(),['examples/rn/ios/project.rb',rn,frameworks,rnOptions.pkg,'document',sha])
      run('xcodebuild',['-project',join(rn,'DomportRN.xcodeproj'),'-scheme','DomportRN',
        '-configuration','Debug','-destination','generic/platform=iOS Simulator','-jobs','2',
        '-derivedDataPath',build,'ARCHS=arm64','build'])
      app = join(build,'Build/Products/Debug-iphonesimulator/DomportRN.app')
      compiled = readFileSync(join(app,name))
    }
    assert(compiled.equals(readFileSync(bundle)))
    writeFileSync(join(out,platform+'-rn.json'),JSON.stringify({sha,platform,
      entry:'examples/rn/index.js',bundleSha256:digest(compiled),reactNative:'0.89.0',hermes:'260318099.0.9'}))
    return app
  } finally { closeSync(fd) }
}
