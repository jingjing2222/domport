import type { NativeResult } from '@domport/client'

/**
 * @capability domport.ios.probe
 * @major 1
 * @targets ios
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
