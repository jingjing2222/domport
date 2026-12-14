(function installInput(port, dom) {
  'use strict'
  const { id, wrap, events, dispatch, define, handler } = dom
  const contacts = new Map()
  const path = (node, type) => node === document ? [document] : port.path(id(node), type).map(wrap)
  const emit = (target, event, time, route) => {
    events.get(event).timeStamp = time
    return dispatch(route ?? path(target, event.type), event, true)
  }
  const pointerNames = ['pointerover', 'pointerenter', 'pointerdown', 'pointermove', 'pointerup',
    'pointercancel', 'pointerout', 'pointerleave', 'gotpointercapture', 'lostpointercapture']
  const touchNames = ['touchstart', 'touchmove', 'touchend', 'touchcancel']
  for (const kind of [...pointerNames, ...touchNames, 'scrollend', 'mousedown', 'mouseup', 'mousemove']) {
    for (const object of [globalThis, Document.prototype, HTMLElement.prototype]) handler(object, kind)
  }
  class PointerEvent extends MouseEvent {
    constructor(type, init = {}) {
      if (!arguments.length) throw new TypeError('Event type required')
      super(type, init)
      const state = events.get(this)
      state.pointerId = init?.pointerId | 0
      state.pointerType = String(init?.pointerType ?? '')
      state.primary = !!init?.isPrimary
      state.pressure = Number(init?.pressure ?? 0)
      state.width = Number(init?.width ?? 1)
      state.height = Number(init?.height ?? 1)
    }
    get pointerId() { return events.get(this).pointerId }
    get pointerType() { return events.get(this).pointerType }
    get isPrimary() { return events.get(this).primary }
    get pressure() { return events.get(this).pressure }
    get width() { return events.get(this).width }
    get height() { return events.get(this).height }
    getCoalescedEvents() { return [] }
    getPredictedEvents() { return [] }
  }
  function local(event) {
    const target = event.target
    const x = event.clientX, y = event.clientY
    if (!target || target === document || !dom.ids.has(target)) return [x, y]
    if (port.pointerLocal) return port.pointerLocal(id(target), x, y)
    const bounds = target.getBoundingClientRect()
    return [x - bounds.left, y - bounds.top]
  }
  define(MouseEvent.prototype, {
    get pageX() { return this.clientX + scrollX },
    get pageY() { return this.clientY + scrollY },
    get offsetX() { return local(this)[0] },
    get offsetY() { return local(this)[1] }
  })
  class Touch {
    constructor(init) {
      if (!init || !init.target) throw new TypeError('Touch target required')
      for (const name of ['identifier', 'clientX', 'clientY', 'pageX', 'pageY', 'screenX', 'screenY',
        'radiusX', 'radiusY', 'rotationAngle', 'force']) this[name] = Number(init[name] ?? 0)
      this.target = init.target
      Object.freeze(this)
    }
  }
  class TouchList {
    constructor(touches) {
      let i = 0
      for (const touch of touches) this[i++] = touch
      this.length = i
      Object.freeze(this)
    }
    item(index) { return this[index >>> 0] ?? null }
    *[Symbol.iterator]() { for (let i = 0; i < this.length; i++) yield this[i] }
  }
  class TouchEvent extends Event {
    constructor(type, init = {}) {
      if (!arguments.length) throw new TypeError('Event type required')
      super(type, init)
      for (const name of ['touches', 'targetTouches', 'changedTouches']) this[name] = new TouchList(init?.[name] ?? [])
    }
  }
  Object.assign(globalThis, { PointerEvent, Touch, TouchList, TouchEvent })

  function active(pointer) {
    const contact = contacts.get(pointer | 0)
    if (!contact) throw new DOMException('Inactive pointer', 'NotFoundError')
    return contact
  }
  define(Element.prototype, {
    setPointerCapture(pointer) {
      const contact = active(pointer)
      if (!this.isConnected) throw new DOMException('Detached target', 'InvalidStateError')
      if (contact.init.buttons) contact.pending = this
    },
    releasePointerCapture(pointer) {
      const contact = active(pointer)
      if (contact.pending === this) contact.pending = null
    },
    hasPointerCapture(pointer) { return contacts.get(pointer | 0)?.pending === this },
    scrollBy(options, y) {
      const delta = arguments.length > 1 ? { left: options, top: y } : options
      this.scrollTo(this.scrollLeft + Number(delta?.left ?? 0), this.scrollTop + Number(delta?.top ?? 0))
    },
    scroll(...args) { this.scrollTo(...args) }
  })
  define(globalThis, {
    scrollBy(...args) { document.scrollingElement?.scrollBy(...args) },
    scroll(...args) { scrollTo(...args) }
  })

  function pointer(contact, target, type, relatedTarget = null, route) {
    const boundary = type === 'pointerenter' || type === 'pointerleave'
    const event = new PointerEvent(type, { ...contact.init, relatedTarget, bubbles: !boundary, composed: !boundary,
      cancelable: !boundary && !type.endsWith('capture') && type !== 'pointercancel' })
    return emit(target, event, contact.time, route)
  }
  // Enter and leave do not bubble. Every crossed ancestor is a separate
  // target. Freeze the two chains before dispatch, since handlers can move
  // nodes, and never send a boundary event across a shared ancestor.
  function boundaries(contact, next) {
    const old = contact.over
    if (old === next) return
    contact.over = next
    const from = old ? path(old, 'pointerleave') : []
    const to = next ? path(next, 'pointerenter') : []
    let exits = from.length
    let entries = to.length
    while (exits && entries && from[exits - 1] === to[entries - 1]) {
      exits--
      entries--
    }
    if (old) pointer(contact, old, 'pointerout', next, from.slice())
    for (let i = 0; i < exits; ++i) pointer(contact, from[i], 'pointerleave', next, from.slice(i))
    if (next) pointer(contact, next, 'pointerover', old, to.slice())
    for (let i = entries - 1; i >= 0; --i) pointer(contact, to[i], 'pointerenter', old, to.slice(i))
  }
  function capture(contact, hit) {
    if (!contact.pending?.isConnected) contact.pending = null
    const old = contact.captured
    if (old && old !== contact.pending) {
      pointer(contact, old.isConnected ? old : document, 'lostpointercapture')
      // The listener can release, replace or remove the pending target.
      if (!contact.pending?.isConnected) contact.pending = null
    }
    const next = contact.pending
    if (next && next !== old) pointer(contact, next, 'gotpointercapture')
    // A request from gotpointercapture changes hasPointerCapture now,
    // but must first pass through loss/gain on the following sample.
    contact.captured = next
    boundaries(contact, next ?? hit)
  }
  function touch(contact, phase) {
    const init = contact.init
    contact.touch = new Touch({ identifier: init.pointerId, target: contact.initial, clientX: init.clientX,
      clientY: init.clientY, pageX: init.clientX + scrollX, pageY: init.clientY + scrollY,
      radiusX: init.width / 2, radiusY: init.height / 2, force: init.pressure })
    const touches = []
    for (const other of contacts.values()) {
      if (other.touch && (phase < 3 || contact !== other)) touches.push(other.touch)
    }
    const event = new TouchEvent(touchNames[phase - 1], { bubbles: true, composed: true, cancelable: phase !== 4,
      touches, targetTouches: touches.filter(t => t.target === contact.initial), changedTouches: [contact.touch] })
    return emit(contact.initial, event, contact.time)
  }
  function mouse(contact, target, type) {
    const event = new MouseEvent(type, { ...contact.init, bubbles: true, cancelable: true, composed: true })
    return emit(target, event, contact.time)
  }
  function focusable(target) {
    return target?.closest?.('input, textarea, select, button, a[href], [tabindex], [contenteditable]')
  }
  // Touch can turn into a scroll or be canceled. Moving focus on down can
  // also commit a new frame and invalidate the host's in-progress native tap.
  // Deliver compatibility mouse events only once the recognizer accepts it.
  function touchMouse(target, init, time) {
    const live = () => target.isConnected && target.ownerDocument === document && !port.matches(id(target), ':disabled')
    const send = (type, buttons) => mouse({ init: { ...init, button: 0, buttons }, time }, target, type)
    if (!live()) return false
    send('mousemove', 0)
    if (!live()) return false
    const focus = send('mousedown', 1)
    if (!live()) return false
    if (focus) {
      focusable(target)?.focus()
      if (!live()) return false
    }
    send('mouseup', 0)
    return target.isConnected && target.ownerDocument === document
  }
  let lastTap = null
  dom.nativePointer = (node, phase, pointerId, pointerType, isPrimary, values) => {
    const [clientX, clientY, pressure, width, height, buttons, time] = values
    let hit = wrap(node)
    if (hit.nodeType !== 1) hit = hit.parentElement ?? document.body
    const touchDevice = pointerType === 'touch'
    const direct = touchDevice || pointerType === 'pen'
    if (phase === 1) {
      lastTap = null
      contacts.set(pointerId, { initial: hit, over: null, captured: null, pending: direct ? hit : null,
        suppressMouse: false, suppressTap: false })
    }
    const contact = active(pointerId)
    contact.time = time
    contact.init = { pointerId, pointerType, isPrimary, clientX, clientY, pressure, width, height,
      button: phase === 2 || phase === 4 ? -1 : 0, buttons }
    if (phase === 1) boundaries(contact, hit)
    else capture(contact, hit)
    const target = contact.captured ?? hit
    const allowed = pointer(contact, target, ['pointerdown', 'pointermove', 'pointerup', 'pointercancel'][phase - 1])
    if (!allowed && phase === 1) contact.suppressMouse = true
    if (touchDevice && !touch(contact, phase)) contact.suppressTap = true
    if (isPrimary && !touchDevice && !contact.suppressMouse && phase !== 4) {
      if (phase === 1 && mouse(contact, target, 'mousedown')) focusable(target)?.focus()
      else if (phase === 2) mouse(contact, target, 'mousemove')
      else if (phase === 3) mouse(contact, target, 'mouseup')
    }
    if (phase >= 3) {
      if (isPrimary) lastTap = {
        initial: contact.initial, target, time, touchDevice, suppress: phase === 4 || contact.suppressTap,
        mouse: touchDevice && !contact.suppressMouse ? contact.init : null
      }
      contact.pending = null
      capture(contact, null)
      contacts.delete(pointerId)
    }
    return allowed && !contact.suppressTap
  }

  // Native recognizers choose whether a click occurred. The pointer path
  // never synthesizes a second click on up.
  const click = dom.click
  dom.click = (nodes, x, y, time, assistive = false) => {
    let target = wrap(nodes[0])
    const completed = assistive ? null : lastTap
    if (!assistive) lastTap = null
    if (target.nodeType !== 1) target = target.parentElement ?? target
    if (completed && completed.initial === target && Math.abs(time - completed.time) < 750) {
      if (completed.suppress) return false
      // Canceling pointerdown suppresses compatibility mouse events, but a
      // removed capture target must never activate the original hit instead.
      if (completed.touchDevice && !completed.target.isConnected) return false
      if (completed.mouse) {
        target = completed.target
        if (!touchMouse(target, completed.mouse, completed.time)) return false
        // A mouse or focus handler may have reparented this control.
        nodes = port.path(id(target), 'click')
      } else if (completed.target.isConnected) target = completed.target
    }
    return activate(target, time, () =>
      click(id(target) === nodes[0] ? nodes : port.path(id(target), 'click'), x, y, time))
  }

  // Keep the script click untrusted and suppress recursion for this element
  // only. An explicit dispatchEvent remains independent of click().
  const clicking = new WeakSet()
  define(HTMLElement.prototype, {
    click() {
      if (clicking.has(this)) return
      clicking.add(this)
      try {
        const event = new MouseEvent('click', { bubbles: true, cancelable: true, composed: true })
        activate(this, event.timeStamp, () => dispatch(path(this, 'click'), event, false))
      } finally { clicking.delete(this) }
    }
  })

  function activate(target, time, sendClick) {
    if (['input', 'button', 'select', 'textarea'].includes(target.localName) &&
        port.matches(id(target), ':disabled')) return false
    return activateCheckable(target, time, sendClick)
  }

  // Explicit MouseEvent dispatch runs the same activation steps, even on
  // disabled inputs. Only native taps and HTMLElement.click() skip those.
  dom.activateCheckable = activateCheckable
  function activateCheckable(target, time, sendClick) {
    const kind = target.localName === 'input' ? target.type.toLowerCase() : ''
    if (kind !== 'checkbox' && kind !== 'radio') return sendClick()
    const previous = target.checked
    const mixed = target.indeterminate
    let choice = null
    if (kind === 'radio' && target.name && !previous) {
      const form = target.form
      const root = target.getRootNode()
      const inputs = root.querySelectorAll('input')
      // querySelectorAll excludes its root. A script can put controls under
      // a detached input, including the previously checked group member.
      const group = root.localName === 'input' ? [root, ...inputs] : inputs
      for (const other of group) {
        if (other !== target && other.type.toLowerCase() === 'radio' && other.name === target.name &&
            other.checked && other.form === form) {
          // The setter clears the group. Keep its previous choice for rollback.
          choice = other
          break
        }
      }
    }
    if (kind === 'checkbox') target.indeterminate = false
    target.checked = kind === 'radio' || !previous
    const allowed = sendClick()
    if (!allowed) {
      target.checked = previous
      if (kind === 'checkbox') target.indeterminate = mixed
      // A click handler may have moved, renamed, or reassociated a peer.
      // Only restore it if it still belongs to this radio button group.
      if (choice && target.name && choice.name === target.name &&
          target.type.toLowerCase() === 'radio' && choice.type.toLowerCase() === 'radio' &&
          choice.getRootNode() === target.getRootNode() && choice.form === target.form) {
        choice.checked = true
      }
    } else if (target.isConnected && (kind === 'checkbox' || (!previous && target.checked))) {
      // A checkbox click still fires both notifications if its listener
      // restored the old value. A radio must actually become selected.
      emit(target, new Event('input', { bubbles: true, composed: true }), time)
      emit(target, new Event('change', { bubbles: true }), time)
    }
    return allowed
  }
  dom.nativeScroll = (node, root, finished, time) => {
    const target = root ? document : wrap(node)
    return emit(target, new Event(finished ? 'scrollend' : 'scroll', { bubbles: root }), time)
  }
})
