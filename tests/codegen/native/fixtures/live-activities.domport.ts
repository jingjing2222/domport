import type { NativeResult } from '@domport/client'

export interface StartRequest {
  template: string
  orderId: string
}

export interface Started {
  id: string
}

/**
 * @capability domport.ios.live-activities
 * @major 1
 * @targets ios
 */
export interface LiveActivities {
  /**
   * @methodId 1
   * @thread ui
   * @scope activities.start
   */
  start(input: StartRequest): Promise<NativeResult<Started>>
}
