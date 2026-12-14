import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { withAndroidOrigin } from '../sites/wordpress/site.mjs'
import { check, command, pins, withBuild } from './device.mjs'
import { collect } from './collect.mjs'
import { androidImage } from '../harness/evidence.mjs'

async function build(dir, packageId) {
  const sdk = process.env.ANDROID_HOME ?? process.env.ANDROID_SDK_ROOT
  const platform = join(sdk, 'platforms', 'android-' + pins.android.compileSdk, 'android.jar')
  const tools = join(sdk, 'build-tools', pins.android.buildTools)
  mkdirSync(join(dir, 'res/xml'), { recursive: true })
  writeFileSync(join(dir, 'res/xml/local.xml'), `<network-security-config>
    <base-config cleartextTrafficPermitted="false"/>
    <domain-config cleartextTrafficPermitted="true"><domain>127.0.0.1</domain></domain-config>
  </network-security-config>`)
  const manifest = join(dir, 'AndroidManifest.xml')
  writeFileSync(manifest, `<manifest xmlns:android="http://schemas.android.com/apk/res/android" package="${packageId}">
    <uses-permission android:name="android.permission.INTERNET"/>
    <application android:networkSecurityConfig="@xml/local" android:allowBackup="false"
        android:theme="@android:style/Theme.Material.Light.NoActionBar">
      <activity android:name="dev.domport.orderprobe.OrderProbe" android:exported="true"/>
    </application>
  </manifest>`)
  const tool = (name, args, options) => command(join(tools, name), args, options)
  const resources = join(dir, 'resources.zip')
  const raw = join(dir, 'unsigned.apk')
  await tool('aapt2', ['compile', '--dir', join(dir,'res'), '-o', resources])
  await tool('aapt2', ['link', '-I', platform, '--manifest', manifest, '--min-sdk-version', '26',
    '--target-sdk-version', String(pins.android.compileSdk), '-o', raw, resources])
  await command('javac', ['-encoding', 'UTF-8', '-source','17','-target','17','-cp', platform,
    '-d', dir, 'OrderProbe.java'])
  await tool('d8', ['--min-api','26','--lib',platform,'--output',dir,join(dir,'dev/domport/orderprobe/OrderProbe.class')])
  await command('zip', ['-q','-j',raw,join(dir,'classes.dex')])
  const apk = join(dir, 'order.apk')
  await tool('zipalign', ['4',raw,apk])
  const ks = join(dir, 'debug.p12')
  const env = { ...process.env, LOCAL_SIGNER: randomBytes(24).toString('hex') }
  await command('keytool', ['-genkeypair', '-storetype','PKCS12','-keystore',ks,'-alias','local',
    '-storepass:env','LOCAL_SIGNER','-keyalg','RSA','-validity','1','-dname','CN=Local browser probe'], { env })
  await tool('apksigner', ['sign','--ks',ks,'--ks-pass','env:LOCAL_SIGNER',apk], { env })
  return apk
}

export function android(server, out, suite) {
  return run(server, out, suite, false)
}

export function developmentAndroid(server, out, suite, stage) {
  assert.equal(stage, 'integration')
  return run(server, out, suite, true)
}

async function run(server, out, suite, development) {
  const serial = process.env.ANDROID_SERIAL
  assert.match(serial, /^emulator-\d+$/, 'Select the isolated Android emulator')
  const adb = (...args) => command('adb', ['-s', serial, ...args])
  assert.equal(await adb('shell','getprop','ro.kernel.qemu'), '1')
  const buildId = await adb('shell','getprop','ro.build.fingerprint')
  const pin = development ? androidImage({
    stage:'integration', osBuild:buildId, abi:await adb('shell','getprop','ro.product.cpu.abi'),
    screen:await adb('shell','wm','size'), density:await adb('shell','wm','density')
  }) : pins.android.avdImages.find(entry => entry.fingerprint === buildId)
  assert.ok(pin, 'Unpinned system image')
  const info = await adb('shell','dumpsys','webviewupdate')
  const version = /Current WebView package \(name, version\): \(([^,]+), ([\d.]+)\)/.exec(info)
  assert.ok(version, 'System WebView package missing')
  if (development && pin.smoke) {
    assert.equal(version[1], 'com.google.android.webview')
    assert.match(version[2], /^\d+\.\d+\.\d+\.\d+$/)
  } else assert.equal(version[2], pin.baseWebView)
  return withBuild(async ({ dir, packageId }) => {
    const apk = await build(dir, packageId)
    assert.match(await adb('install','-t',apk), /Success/)
    try {
      return await withAndroidOrigin(serial, server.ports, () => collect(server, {
        engine: 'AndroidWebView', version: { build: buildId, package: version[1], webview: version[2] },
        async open(url) {
          check(url, server)
          const start = await adb('shell','am','start','-W','-n',packageId + '/dev.domport.orderprobe.OrderProbe',
            '--es','url',url)
          assert.match(start, /Status: ok/)
          return {
            screenshot: () => command('adb', ['-s',serial,'exec-out','screencap','-p'],
              { binary: true, timeout: 15_000 }),
            close: () => adb('shell','am','force-stop',packageId)
          }
        }
      }, out, suite))
    } finally {
      assert.match(await adb('uninstall', packageId), /Success/)
    }
  })
}
