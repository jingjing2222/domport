import React, { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState } from 'react'
import { requireNativeComponent } from 'react-native'
import { commands, encodeSource } from './request.js'

const Surface = requireNativeComponent('DomportDocument')

// Queue only document-level commands. A native receipt keeps consecutive
// imperative calls distinct even if React batches the surrounding JS updates.
export const DomportView = forwardRef(function DomportView({
  source, reloadKey, onFirstMount, onFirstContentPresented, onError, onDisposed, style, testID
}, ref) {
  const sequence = useRef(0)
  const closed = useRef(false)
  const [queue, setQueue] = useState([])
  const send = useCallback(input => {
    if (closed.current) return
    if (input.kind === 'dispose') closed.current = true
    const request = { ...input, sequence: String(++sequence.current) }
    setQueue(prior => [...prior, request])
  }, [])
  const last = useRef()
  useEffect(() => {
    if (last.current?.source === source && last.current?.reloadKey === reloadKey) return
    last.current = { source, reloadKey }
    send(encodeSource(source))
  }, [source, reloadKey, send])
  useImperativeHandle(ref, () => commands(send), [send])

  const handle = useCallback(({ nativeEvent: event }) => {
    if (event.type === 'receipt') {
      setQueue(prior => prior[0]?.sequence === event.sequence ? prior.slice(1) : prior)
      return
    }
    if (event.type === 'disposed') { onDisposed?.(event); return }
    if (closed.current) return
    if (event.type === 'mount') onFirstMount?.(event)
    if (event.type === 'presented') onFirstContentPresented?.(event)
    if (event.type === 'error') onError?.(event)
  }, [onFirstMount, onFirstContentPresented, onError, onDisposed])
  return React.createElement(Surface, { style, testID, collapsable: false,
    request: queue[0], onHostEvent: handle })
})
