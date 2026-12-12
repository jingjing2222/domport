(function installEditors(port, dom) {
  'use strict'
  if (!port.editorValue) return
  const { id, wrap, events, dispatch, define, handler } = dom
  const changed = new WeakSet()
  function fire(target, event, time) {
    events.get(event).timeStamp = time
    const path = target === document ? [document] : port.path(id(target), event.type).map(wrap)
    return dispatch(path, event, true)
  }
  for (const name of ['beforeinput', 'compositionstart', 'compositionupdate', 'compositionend',
      'select', 'selectionchange', 'focusin', 'focusout', 'paste']) {
    for (const prototype of [globalThis, Document.prototype, HTMLElement.prototype]) handler(prototype, name)
  }
  class InputEvent extends Event {
    constructor(type, init = {}) {
      if (!arguments.length) throw new TypeError('Event type required')
      super(type, init)
      const state = events.get(this)
      state.data = init?.data == null ? null : String(init.data)
      state.inputType = String(init?.inputType ?? '')
      state.isComposing = !!init?.isComposing
      state.dataTransfer = init?.dataTransfer ?? null
    }
    get inputType() { return events.get(this).inputType }
    get data() { return events.get(this).data }
    get isComposing() { return events.get(this).isComposing }
    get dataTransfer() { return events.get(this).dataTransfer }
    getTargetRanges() { return [] }
  }
  class CompositionEvent extends Event {
    constructor(type, init = {}) {
      if (!arguments.length) throw new TypeError('Event type required')
      super(type, init)
      events.get(this).data = String(init?.data ?? '')
    }
    get data() { return events.get(this).data }
  }
  Object.assign(globalThis, { InputEvent, CompositionEvent })

  function selection(target) { return port.editorSelection(id(target)) }
  const values = {
    get value() { return port.editorValue(id(this)) },
    set value(value) { port.editorWrite(id(this), value === null ? '' : String(value)) }
  }
  define(HTMLInputElement.prototype, values)
  define(HTMLTextAreaElement.prototype, values)
  define(HTMLInputElement.prototype, {
    get selectionStart() { return selection(this)[0] },
    set selectionStart(value) {
      const start = value >>> 0
      this.setSelectionRange(start, Math.max(start, this.selectionEnd), this.selectionDirection)
    },
    get selectionEnd() { return selection(this)[1] },
    set selectionEnd(value) { this.setSelectionRange(this.selectionStart, value, this.selectionDirection) },
    get selectionDirection() {
      const [start, end, backward] = selection(this)
      return backward ? 'backward' : start === end ? 'none' : 'forward'
    },
    set selectionDirection(value) { this.setSelectionRange(this.selectionStart, this.selectionEnd, value) },
    setSelectionRange(start, end, direction = 'none') {
      if (arguments.length < 2) throw new TypeError('Two offsets required')
      port.editorSelect(id(this), start >>> 0, end >>> 0, direction === 'backward')
    },
    setRangeText(replacement, start, end, mode = 'preserve') {
      if (arguments.length === 1) { start = this.selectionStart; end = this.selectionEnd }
      else if (arguments.length < 3) throw new TypeError('Replacement and range required')
      start >>>= 0
      end >>>= 0
      if (start > end) throw new DOMException('Reversed range', 'IndexSizeError')
      if (!['select', 'start', 'end', 'preserve'].includes(mode)) throw new TypeError('Invalid mode')
      port.editorReplace(id(this), String(replacement), start, end, mode)
    },
    select() { this.setSelectionRange(0, this.value.length) },
    get readOnly() { return this.hasAttribute('readonly') },
    set readOnly(value) { this.toggleAttribute('readonly', !!value) }
  })
  dom.editorFocus = (target, focused) => {
    port.editorFocus(id(target), focused)
    if (!focused && changed.delete(target)) fire(target, new Event('change', { bubbles: true }), performance.now())
  }
  const flags = { bubbles: true, composed: true }
  function inputEvent(type, inputType, data, isComposing) {
    return new InputEvent(type, { ...flags, inputType, data: data || null, isComposing,
      cancelable: type === 'beforeinput' && !isComposing && inputType !== 'insertCompositionText' })
  }
  dom.editorBefore = (node, inputType, data, [edited, started, composing], update, time) => {
    const target = wrap(node)
    if (started) fire(target, new CompositionEvent('compositionstart', flags), time)
    if (update != null) fire(target, new CompositionEvent('compositionupdate', { ...flags, data: update }), time)
    if (!edited) return true
    if (inputType === 'insertFromPaste' && !fire(target, new Event('paste', { ...flags, cancelable: true }), time)) return false
    return fire(target, inputEvent('beforeinput', inputType, data, composing), time)
  }
  dom.editorAfter = (node, inputType, data, [edited, composing, selectionChanged], end, focus, time) => {
    const target = wrap(node)
    if (focus === 1) target.focus()
    if (edited) {
      changed.add(target)
      fire(target, inputEvent('input', inputType, data, composing), time)
    }
    if (end != null) fire(target, new CompositionEvent('compositionend', { ...flags, data: end }), time)
    if (selectionChanged) {
      if (target.selectionStart !== target.selectionEnd) fire(target, new Event('select', { bubbles: true }), time)
      fire(target, new Event('selectionchange'), time)
      fire(document, new Event('selectionchange'), time)
    }
    if (focus === 2) target.blur()
  }
})
