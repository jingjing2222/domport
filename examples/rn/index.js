import React, { useMemo, useRef, useState } from 'react'
import { AppRegistry, Platform, Pressable, Text, View } from 'react-native'
import { DomportView } from '@domport/react-native'

function Button({ label, press }) {
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={label} testID={label} onPress={press}
        style={{ padding: 16, backgroundColor: '#194c38', borderRadius: 8 }}>
      <Text style={{ fontSize: 16, color: '#fff' }}>{label}</Text>
    </Pressable>
  )
}

function App({ inputJSON }) {
  const input = useMemo(() => JSON.parse(inputJSON), [inputJSON])
  const document = useRef(null)
  const [revision, setRevision] = useState(0)
  const [status, setStatus] = useState('Opening')
  const source = useMemo(() => input.kind === 'document'
    ? { ...input, content: new Uint8Array(input.content) } : input, [input])
  return (
    <View style={{ flex: 1, backgroundColor: '#fff', paddingTop: Platform.OS === 'ios' ? 62 : 0 }}>
      <View style={{ padding: 10, flexDirection: 'row', alignItems: 'center', gap: 10 }}>
        <Button label="Reload" press={() => setRevision(n => n + 1)} />
        <Button label="Dispose" press={() => document.current?.dispose()} />
        <Text accessibilityLabel={status} style={{ color: '#111', fontSize: 15 }}>{status}</Text>
      </View>
      <DomportView ref={document} testID="document" style={{ flex: 1 }}
        source={source} reloadKey={String(revision)}
        onFirstMount={event => setStatus('Mounted ' + event.generation)}
        onFirstContentPresented={event => setStatus('Presented ' + event.generation)}
        onDisposed={() => setStatus('Closed')}
        onError={event => setStatus('Error ' + event.code)}/>
    </View>
  )
}

AppRegistry.registerComponent('DomportExample', () => App)
