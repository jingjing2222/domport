import type { NativeResult } from '@domport/client'
import { haptics } from '@domport/haptics'
import { probe as ios } from '@domport/ios/probe'
import { probe as android } from '@domport/android/probe'
import { roundTrip, type Envelope } from './round-trip.js'
import { liveActivities } from './live-activities.js'

const supported: boolean = haptics.selectionChanged.isSupported()
const request: Promise<NativeResult<void>> = haptics.selectionChanged()
const response: Promise<NativeResult<string>>[] = [ios.ping(), android.ping()]
const valid: Envelope = {
  id: '9007199254740993', phase: 'paid', enabled: true,
  scores: [3, null], special: null, records: [], note: null,
}
const value: Promise<NativeResult<Envelope>> = roundTrip.echo(valid)
const amount: Promise<NativeResult<number>> = roundTrip.measure('fee', true)
void liveActivities.start({ template: 'order', orderId: valid.id })
void [supported, request, response, value, amount]

// @ts-expect-error invalid argument count
haptics.selectionChanged('extra')
// @ts-expect-error enum value is outside the contract
roundTrip.echo({ ...valid, phase: 'unknown' })
// @ts-expect-error explicit null is required
roundTrip.echo({ ...valid, special: undefined })
// @ts-expect-error absent is different from a present undefined
roundTrip.echo({ ...valid, note: undefined })
// @ts-expect-error string IDs do not lose precision
liveActivities.start({ template: 'order', orderId: 5 })
