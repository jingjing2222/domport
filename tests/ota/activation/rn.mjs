// Spawned by the suite while its independent TLS listener remains live.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { android } from '../../../examples/rn/android/run.mjs'
import { ios } from '../../../examples/rn/ios/run.mjs'
import { digest, json, logged, text } from '../../../examples/rn/native.mjs'
import { encodeSource } from '../../../packages/react-native/request.js'

const [platform, work, out, sha, stage] = process.argv.slice(2)
assert.equal(text('git', 'rev-parse', 'HEAD'), sha)
assert(['ios', 'android'].includes(platform))
const assets = join(work, 'assets')
const request = encodeSource({ kind: 'app', appId: 'catalog', channel: 'stable' })
const sourceBytes = Buffer.from(JSON.stringify(request))
writeFileSync(join(assets, 'input.json'), sourceBytes, { flag: 'wx' })
const entry = join(assets, platform === 'ios' ? 'main.jsbundle' : 'index.android.bundle')
logged(join(out, 'metro.log'), process.execPath, ['examples/rn/bundle.mjs', platform, entry])
const bundle = readFileSync(entry)
const app = 'dev.domport.activation.r' + randomUUID().replaceAll('-', '')
const driver = platform === 'ios' ? ios : android
const native = await driver({ sha, stage, standard: false, recovery: true, work, out, app, sourceBytes, bundle })
json(join(out, 'installed.json'), {
  ...native, sha, platform, runner: process.env.RUNNER ?? 'local-arm64',
  source: request.kind, origin: 'app:' + request.appId, sourceSha256: digest(sourceBytes),
  bundleSha256: digest(readFileSync(join(assets, 'bundled.dpk'))), bundleKind: 'registered-app',
  metroSha256: digest(bundle), reactNative: '0.89.0', hermes: '260318099.0.9'
})
