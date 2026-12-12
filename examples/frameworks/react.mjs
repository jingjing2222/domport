import React, { useLayoutEffect, useRef, useState } from 'react'
import { createRoot, hydrateRoot } from 'react-dom/client'

const h = React.createElement
export function Counter({ onCommit, onPress, onRendered }) {
  const [count, setCount] = useState(0)
  const [left, place] = useState(null)
  const action = useRef(null)
  const hint = useRef(null)
  useLayoutEffect(() => {
    onRendered?.(count)
    const position = action.current.offsetWidth - hint.current.offsetWidth
    if (left !== position) place(position)
    else onCommit(count)
  }, [count, left])
  return h('section', { className: 'counter' },
    h('h1', null, 'React DOM'),
    h('input', { id: 'note', type: 'text', 'aria-label': 'Note' }),
    h('button', {
      id: 'action', type: 'button', ref: action,
      className: count % 2 ? 'narrow' : 'wide',
      onClick(event) {
        onPress(event.nativeEvent, event.currentTarget, count + 1)
        setCount(previous => previous + 1)
      },
    }, 'Count ' + count),
    h('div', { id: 'hint', role: 'tooltip', ref: hint,
      style: left == null ? {} : { marginLeft: left },
    }, 'Step ' + count))
}

export function launch(root, onCommit, onPress, onRendered) {
  const counter = h(Counter, {onCommit, onPress, onRendered})
  if (root.hasChildNodes()) hydrateRoot(root, counter)
  else createRoot(root).render(counter)
}
