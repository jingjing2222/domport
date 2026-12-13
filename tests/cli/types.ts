import type { DomportHandle, DomportProps, Source } from '../../packages/react-native/index.js'
import type { DocumentHost } from '../../contracts/host.js'

function host(handle: DomportHandle, source: Source): DomportProps {
  const port: DocumentHost = handle
  port.loadURL('https://example.test/')
  port.load({ kind:'document', content:new Uint8Array([65]), baseURL:'https://example.test/' })
  handle.open('catalog', 'preview')
  port.back()
  port.forward()
  port.retry()
  port.cancel()
  port.dispose()
  // @ts-expect-error no node operations in the host API
  handle.appendChild('div')
  return { source, onFirstMount:e => String(e.generation), onDisposed:e => String(e.surfaceId) }
}
void host
