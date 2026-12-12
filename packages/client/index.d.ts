export type NativeResult<T> =
  | { status: 'ok'; value: T }
  | { status: 'unavailable'; reason: 'unsupported' | 'incompatible' }
  | { status: 'denied'; reason: 'policy' | 'permission' }
  | { status: 'cancelled' }
  | { status: 'failed'; code: string }

export interface NativeMethod<A extends unknown[], T> {
  (...args: A): Promise<NativeResult<T>>
  isSupported(): boolean
}
