import type { NativeResult } from '@domport/client'

/**
 * @capability domport.haptics
 * @major 1
 * @targets ios android
 */
export interface Haptics {
  /**
   * @methodId 1
   * @thread ui
   * @scope haptics.selection
   */
  selectionChanged(): Promise<NativeResult<void>>
}
