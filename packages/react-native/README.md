# @domport/react-native

Install the workspace with pnpm. The wrapper uses React Native 0.89.0 and a
single native document. A React rerender leaves the document in place when
`source` and `reloadKey` have stable identities.

```jsx
import React, { useMemo, useRef } from 'react'
import { DomportView } from '@domport/react-native'

export function Screen({ appId }) {
  const host = useRef(null)
  const source = useMemo(() => ({ kind: 'app', appId }), [appId])
  return <DomportView ref={host} source={source} style={{ flex: 1 }} />
}
```

The other sources are `{kind:'url',url}` and
`{kind:'document',baseURL,content:Uint8Array}`. The ref supports
`open(appId,channel?)`, `loadURL(url)`, `load(document)`, `back()`, `forward()`,
`retry()`, `cancel()` and `dispose()`. Changing `reloadKey` resubmits the source.
The native receipt acknowledges acceptance into the host API. The public
events `onFirstMount`, `onFirstContentPresented`, `onError` and `onDisposed`
carry separate surface, generation, revision and clock fields. A native
presentation observer is required to report the presentation event.

For iOS, compile the two files under `ios` alongside the Domport SDK, React
and Hermes. Set `DomportDocument.services` before React Native starts.
Use `runtime()` and `attached(_:runtime:)` to supply profile ownership and
observers. For Android, register the library project as in the example
settings and add `DomportPackage(services)` to the React package list.
The factory receives the new host in `runtime(view)`. The provided runtime
must belong to one host. Both platforms call the provider's `open` hook
for app/channel selection and `disposed` during teardown. Implementors
keep registration, grants, release leases, trust anchors, cookies and
storage native. Document JS receives no React Native bridge.

Direct navigation needs the linked navigation and network runtime.
Verified app launch needs the native release store and resolver. Missing
services report a host failure. The example passes no private capabilities
to the local HTML input. RN controls never evaluate document scripts or
render child nodes. The shared runtime handles input, style and mutations.
