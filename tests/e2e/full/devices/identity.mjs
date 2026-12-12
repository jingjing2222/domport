import { runners } from '../../../harness/evidence.mjs'

export class Unavailable extends Error {
  constructor(reason) {
    super(reason)
    this.code = 'DOMPORT_UNAVAILABLE'
  }
}

export function requireTarget(ok, reason) {
  if (!ok) throw new Unavailable(reason)
}

// Whitelist output fields. The underlying device inventories can contain
// hardware identifiers, user names and network addresses.
function match(platform, model, os, osBuild) {
  const pin = runners[platform].physical
  requireTarget(model === pin.model && os === pin.os && osBuild === (pin.build ?? pin.fingerprint),
    'Hardware or OS build differs from the frozen matrix')
  return { available: true, physical: true, platform, device: model, model, os, osBuild }
}

export function appleIdentity(details) {
  const { hardwareProperties: hw, deviceProperties: os, connectionProperties: link } = details
  requireTarget(hw?.reality === 'physical' && hw.platform === 'iOS', 'Expected an iOS handset')
  requireTarget(link?.pairingState === 'paired' && link.tunnelState === 'connected' &&
    os?.bootState === 'booted' && os.developerModeStatus === 'enabled' && os.ddiServicesAvailable === true,
  'Paired iPhone is offline or developer services are unavailable')
  return match('ios', hw.marketingName, os.osVersionNumber, os.osBuildUpdate)
}

export function androidIdentity(props) {
  const pin = runners.android.physical
  requireTarget(props.boot === '1' && props.emulator !== '1' && props.abi === pin.abi &&
    props.api === String(pin.api), 'Expected the connected ARM64 Android handset')
  requireTarget(props.screen.includes('Physical size: ' + pin.screen) && props.screen.endsWith(pin.screen) &&
    props.density.includes('Physical density: ' + pin.nativeDpi) &&
    props.density.endsWith('Override density: ' + pin.overrideDpi), 'Display differs from the frozen matrix')
  return match('android', props.model, props.os, props.osBuild)
}

export function applicationId(appId) {
  requireTarget(/^dev\.domport\.[a-z][a-z0-9]{1,32}\.r[0-9a-f]{16,64}$/.test(appId),
    'Expected a fresh, randomized Domport test application ID')
  return appId
}

export function containerFile(platform, file) {
  const segments = file.split('/')
  requireTarget(segments.length > 1 && segments[0] === (platform === 'ios' ? 'Documents' : 'files') &&
    segments.slice(1).every(segment => /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,119}$/.test(segment)),
  'Expected a file in the temporary test application')
  return file
}
