import test from 'node:test'
import assert from 'node:assert/strict'
import { runners } from '../../../harness/evidence.mjs'
import { androidIdentity, appleIdentity, applicationId, containerFile } from './identity.mjs'
import { inspectDevice, iosSigning, withPhysicalApp } from './index.mjs'

test('live paired handset, exact build and whitelisted identity', () => {
  const pin = runners.ios.physical
  const detail = {
    hardwareProperties: { platform: 'iOS', reality: 'physical', marketingName: pin.model, serialNumber: 'private' },
    connectionProperties: { pairingState: 'paired', tunnelState: 'connected', address: 'private' },
    deviceProperties: { bootState: 'booted', ddiServicesAvailable: true, developerModeStatus: 'enabled',
      osVersionNumber: pin.os, osBuildUpdate: pin.build, name: 'private' }
  }
  const verified = appleIdentity(detail)
  assert.equal(verified.osBuild, pin.build)
  assert(!JSON.stringify(verified).includes('private'))
  for (const [group, key] of [['hardwareProperties', 'reality'], ['connectionProperties', 'pairingState'],
    ['connectionProperties', 'tunnelState'], ['deviceProperties', 'osBuildUpdate'],
    ['deviceProperties', 'bootState'], ['deviceProperties', 'ddiServicesAvailable']]) {
    const altered = structuredClone(detail)
    delete altered[group][key]
    assert.throws(() => appleIdentity(altered))
  }
})

test('Android requires the physical image and dimensions', () => {
  const pin = runners.android.physical
  const device = { boot: '1', emulator: '0', abi: pin.abi, api: String(pin.api), osBuild: pin.fingerprint,
    model: pin.model, os: pin.os, screen: 'Physical size: ' + pin.screen,
    density: 'Physical density: ' + pin.nativeDpi + '\nOverride density: ' + pin.overrideDpi }
  assert.equal(androidIdentity(device).osBuild, pin.fingerprint)
  for (const altered of [{ boot: '0' }, { emulator: '1' }, { os: '16' }, { screen: 'other' },
    { osBuild: runners.android.avdImages[0].fingerprint }, { density: 'Override density: 450' }]) {
    assert.throws(() => androidIdentity({ ...device, ...altered }))
  }
})

test('only randomized app IDs and confined app documents are valid', () => {
  applicationId('dev.domport.wpt.r' + 'a'.repeat(32))
  for (const bad of ['dev.domport.playground', 'dev.domport.wpt.rab', 'com.other.r' + 'f'.repeat(16)]) {
    assert.throws(() => applicationId(bad))
  }
  containerFile('ios', 'Documents/trace.json')
  containerFile('android', 'files/output/control.bin')
  for (const bad of ['/private/raw.json', 'Documents/../name', 'Documents/', 'Documents/foo name', 'files/private']) {
    assert.throws(() => containerFile('ios', bad))
  }
  for (const bad of ['files/$name', 'files/x;ls', 'files/sub/../../private']) {
    assert.throws(() => containerFile('android', bad))
  }
})

test('no device access or signing without explicit selection', async () => {
  delete process.env.DOMPORT_PHYSICAL_RUN
  delete process.env.DOMPORT_IOS_TEAM
  assert.throws(iosSigning)
  for (const platform of ['ios', 'android']) {
    assert.equal(inspectDevice(platform).available, false)
    await assert.rejects(withPhysicalApp({ platform, appId: 'dev.domport.wpt.r' + 'a'.repeat(32),
      sha: 'b'.repeat(40), artifact: '/unused' }, () => assert.fail()), /No physical run/)
  }
})
