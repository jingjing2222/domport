(function installAccessibility(port, dom) {
  'use strict'
  const { wrap, dispatch, events } = dom
  dom.assistiveAction = (node, action, time, stepX, stepY) => {
    const target = wrap(node)
    if (!target.isConnected || target.disabled || target.getAttribute('aria-disabled') === 'true') return
    function emit(name) {
      const event = new Event(name, { bubbles: true, composed: name === 'input' })
      events.get(event).timeStamp = time
      dispatch(port.path(node, name).map(wrap), event, true)
    }
    if (action === 1) {
      // Reuse normal activation, including checkbox/radio preactivation,
      // cancellation and change. This source is independent of pointer capture.
      target.focus()
      if (target.isConnected) dom.click(port.path(node, 'click'), 0, 0, time, true)
    } else if (action === 2) {
      target.focus()
    } else if (action === 4 || action === 8) {
      const number = (key, fallback) => {
        const value = target.getAttribute(key)
        return value !== null && Number.isFinite(Number(value)) ? Number(value) : fallback
      }
      const minimum = number('aria-valuemin', number('min', 0))
      const maximum = Math.max(minimum, number('aria-valuemax', number('max', 100)))
      const step = number('step', 1)
      const current = number('aria-valuenow', Number(target.value) || 0)
      const next = Math.max(minimum, Math.min(maximum, current + (action === 4 ? 1 : -1) * (step > 0 ? step : 1)))
      if (current === next) return
      if (target.localName === 'input') target.value = String(next)
      if (target.localName !== 'input' || target.hasAttribute('aria-valuenow')) {
        target.setAttribute('aria-valuenow', String(next))
      }
      emit('input')
      emit('change')
    } else if (action === 16 || action === 32) {
      const direction = action === 16 ? 1 : -1
      // CSSOM integer sizes can be equal even when a native pixel is reachable.
      if (stepY > 0) target.scrollTop += direction * stepY
      else target.scrollLeft += direction * stepX
      dom.nativeScroll(node, target === document.body, false, time)
      dom.nativeScroll(node, target === document.body, true, time)
    }
  }
})
