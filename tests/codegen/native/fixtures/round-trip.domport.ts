import type { NativeResult } from '@domport/client'

export type Phase = 'draft' | 'paid' | '승인' | 'value$with"quotes'
export interface Detail {
  code: string
  count: number
}
export interface Envelope {
  id: string
  enabled: boolean
  phase: Phase
  scores: Array<number | null>
  special: null
  labels?: readonly string[]
  note?: string | null
  records: ReadonlyArray<Detail>
}

/**
 * @capability domport.round-trip
 * @major 2
 * @minor 1
 * @targets ios android
 * @testOnly
 */
export interface RoundTrip {
  /**
   * @methodId 7
   * @thread ui
   * @scope test.echo
   */
  echo(input: Envelope): Promise<NativeResult<Envelope>>
  /**
   * @methodId 9
   * @thread ui
   * @scope test.measure
   */
  measure(input: string, flag: boolean): Promise<NativeResult<number>>
}
