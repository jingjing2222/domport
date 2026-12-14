// Proposed API and P03 code generation targets. Include both probes only in test apps.
import { haptics } from '@domport/haptics'
import { probe as ios } from '@domport/ios/probe'
import { probe as android } from '@domport/android/probe'

export async function checkExtensions() {
  const first = haptics.selectionChanged()
  const second = haptics.selectionChanged()
  const [h1, h2, i, a] = await Promise.all([first, second, ios.ping(), android.ping()])
  return { h1, h2, i, a }
}
