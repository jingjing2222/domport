/** Host/React Native properties describe a whole document. Child changes stay native. */
export type Source =
  | { kind: 'app'; appId: string; channel?: string }
  | { kind: 'url'; url: string }
  | { kind: 'document'; baseURL: string; content: Uint8Array }
export interface HostEvent {
  surfaceId: string
  generation: string
  revision: string
  monotonicNs: string
}
export interface HostEvents {
  onFirstMount?(event: HostEvent): void
  onFirstContentPresented?(event: HostEvent): void
  onError?(event: HostEvent & { code: string }): void
}
export type HostProps = HostEvents & { source: Source; reloadKey?: string }
export interface DocumentHost extends HostEvents {
  open(appId: string): void
  loadURL(url: string): void
  load(document: Extract<Source, { kind: 'document' }>): void
  back(): void
  forward(): void
  retry(): void
  cancel(): void
  dispose(): void
}
export type HostCommand =
  | { command: 'run'; source: Source; target: 'ios' | 'android'; output: string }
  | { command: 'codegen'; kind: 'native' | 'webidl' | 'all'; check: boolean }
  | { command: 'compare'; inputs: string[]; output: string }
  | { command: 'ota'; action: 'pack' | 'verify' | 'serve' | 'status' | 'activate'; manifest: string }

export type NativeResult<T> =
  | { status: 'ok'; value: T }
  | { status: 'unavailable'; reason: 'unsupported' | 'incompatible' }
  | { status: 'denied'; reason: 'policy' | 'permission' }
  | { status: 'cancelled' }
  | { status: 'failed'; code: string }
export interface Requirement {
  id: string; major: number; minMinor: number; methods: number[]; required: boolean
}
export interface Requirements { format: 1; features: Requirement[] }
export interface SignedResource {
  path: string; size: number; sha256: string; mime: string
  headers: [string, string][]
}
export interface AppManifest {
  format: 1; app: string; channel: string; release: string; sequence: number
  origin: string; entry: string; files: SignedResource[]
  compatibility: { abi: number; engine: string; targets: ('ios' | 'android')[]; requirements: Requirements }
}
export type LaunchEvent =
  | 'entry' | 'verified' | 'read' | 'vm' | 'parsed' | 'evaluated' | 'layout' | 'mounted'
  | 'presented' | 'first-input' | 'initialized' | 'failed' | 'closed' | 'background' | 'update-check'
export type EvidenceStatus = 'PASS' | 'FAIL' | 'NOT RUN' | 'BLOCKED'
export interface Result { status: EvidenceStatus; sha: string; evidence: string }
export interface Observation {
  sha: string; bundleSha256: string; runner: string; device: string; osBuild: string
  surfaceId: string; generation: string; requestId: string | null; elementId: string | null
  type: string; sequence: number; monotonicNs: string; origin: string
  engine: 'domport' | 'webview' | 'native' | 'chromium' | 'webkit' | 'contract'
  adapter: 'uikit' | 'android-view' | 'rn-ios' | 'rn-android' | 'browser' | 'double'
  data: Record<string, unknown>
}
