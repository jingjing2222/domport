import type { ForwardRefExoticComponent, RefAttributes } from 'react'
import type { StyleProp, ViewStyle } from 'react-native'
import type { DocumentHost, HostEvent, HostProps, Source } from '../../contracts/host.js'
export type { Source, HostEvent }
export type DomportHandle = Omit<DocumentHost, 'onFirstMount' | 'onFirstContentPresented' | 'onError' | 'open'> & {
  open(appId: string, channel?: string): void
}
export interface DomportProps extends HostProps {
  style?: StyleProp<ViewStyle>
  testID?: string
  onDisposed?(event: HostEvent): void
}
export declare const DomportView: ForwardRefExoticComponent<DomportProps & RefAttributes<DomportHandle>>
