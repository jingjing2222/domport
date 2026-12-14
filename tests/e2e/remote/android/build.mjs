import { runtimeDigest } from '../../../harness/android-runtime.mjs'
import { appendFileSync, closeSync, copyFileSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { patch } from '../stage.mjs'

function instrument(project) {
  const sdk = join(project,'platforms/android')
  const remote = join(sdk,'remote/src/main')
  appendFileSync(join(remote,'cpp/remote.c'),readFileSync(new URL('observe.c',import.meta.url)))
  const object = 'internal object RemoteNative {'
  patch(join(remote,'kotlin/dev/domport/RemoteNavigation.kt'),object,object+`
    @JvmStatic external fun observe(handle: Long, payload: ByteArray): ByteArray?`)
  const ready = '    private fun whenReady(action: () -> Unit) = schedule {'
  patch(join(sdk,'runtime/src/main/kotlin/dev/domport/NativeRuntime.kt'),ready,`
    fun inspectRemote(query: ByteArray, progress: (String) -> Unit, callback: (ByteArray?) -> Unit) {
        check(!stopped.get())
        schedule {
            // A pre-layout inspection must report that no snapshot is
            // available. Waiting for resize can hide the original error.
            progress("document")
            val bytes = if (handle == 0L) null else RemoteNative.observe(handle,query)
            progress("observed")
            main.post { callback(bytes) }
        }
    }
` + ready)
}

export async function buildAndroid({project,sha},out,abi) {
  instrument(project)
  const assets = join(project,'test-config')
  mkdirSync(assets)
  writeFileSync(join(assets,'navigation.json'),'{}')
  patch(join(project,'examples/android/build.gradle.kts'),'"dev.domport.urlprobe"','"dev.domport.sitechecks"')
  const host = join(project,'tests/url/hosts/android')
  for (const name of ['URLSession.kt','RemoteControl.kt']) {
    copyFileSync(new URL(name,import.meta.url),join(host,name))
  }
  const fd = openSync(join(out,'android-build.log'),'w')
  try {
    execFileSync('./gradlew',['--max-workers','2','-PdomportAbi='+abi,
      '-PdomportBuildSha='+sha,'-PdomportRemoteTestCA','-PdomportURLProbe='+assets,
      ':playground:assembleDebug'],{cwd:join(project,'platforms/android'),stdio:['ignore',fd,fd],timeout:900000})
  } finally { closeSync(fd) }
  const apk = join(project,'examples/android/build/outputs/apk/debug/playground-debug.apk')
  const hash = await runtimeDigest(apk,abi,['Java_dev_domport_RemoteNative_observe'])
  writeFileSync(join(out,'android-runtime.sha256'),hash+'\n')
  return apk
}
