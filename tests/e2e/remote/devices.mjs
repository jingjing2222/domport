import assert from 'node:assert/strict'
import { withBuild } from './stage.mjs'
import { buildAndroid } from './android/build.mjs'
import { buildIOS } from './ios/build.mjs'
import { buildRN,rnOptions } from './rn.mjs'
import { emulator } from './android/device.mjs'
import { withSimulator } from './ios/device.mjs'

export async function withHosts({sha,stage,out,platform},use) {
  assert(['ios','android'].includes(platform))
  return withBuild(sha,async options => {
    const android = platform === 'android' && emulator(stage)
    const app = android ? await buildAndroid(options,out,android.abi) : buildIOS(options,out)
    const rn = await buildRN(options,out,platform,android?.abi)
    const both = controller => controller.withInstall(app,native =>
      controller.withInstall(rn,react => use([native,react]),rnOptions))
    return android ? both(android) : withSimulator(both)
  })
}
