import type { NativeResult } from '@domport/client'

/**
 * @capability domport.android.probe
 * @major 1
 * @targets android
 * @testOnly
 */
export interface Probe {
  /**
   * @methodId 1
   * @thread ui
   * @scope probe.ping
   */
  ping(): Promise<NativeResult<string>>
}
