// Observe the Rust mutation journal in sequence order. A native append to a
// streaming text run is materialized only when a matching observer wants it.
(function installMutations(port, dom) {
  'use strict'
  const { brands, token, list, wrap, id, report } = dom
  const queue = queueMicrotask
  const observers = brands.MutationObserver = new WeakMap()
  const records = brands.MutationRecord = new WeakMap()
  const registered = new Set()
  const pending = new Set()
  let queued = false
  let batch = null

  class MutationRecord {
    constructor(secret, raw, target, oldValue) {
      if (secret !== token) throw new TypeError('Illegal constructor')
      const added = (raw.added ?? []).map(wrap)
      const removed = (raw.removed ?? []).map(wrap)
      records.set(this, {
        type: raw.type, target, oldValue,
        addedNodes: list(() => added),
        removedNodes: list(() => removed),
        previousSibling: wrap(raw.previous), nextSibling: wrap(raw.next),
        attributeName: raw.name ?? null, attributeNamespace: raw.namespace ?? null
      })
    }
  }
  for (const key of ['type','target','oldValue','addedNodes','removedNodes','previousSibling','nextSibling','attributeName','attributeNamespace']) {
    Object.defineProperty(MutationRecord.prototype, key, { configurable: true, get() { return records.get(this)[key] } })
  }
  function notify() {
    queued = false
    const delivery = [...pending]
    pending.clear()
    for (const observer of delivery) {
      const state = observers.get(observer)
      state.transient.clear()
      if (!state.records.length) continue
      const snapshot = state.records
      state.records = []
      try { state.callback.call(observer, snapshot, observer) } catch (error) { report(error) }
    }
  }
  function schedule(observer) {
    pending.add(observer)
    if (!queued) {
      queued = true
      queue(notify)
    }
  }
  function dispatch(raw) {
    const target = wrap(raw.target)
    for (const observer of registered) {
      const state = observers.get(observer)
      let matched = false, old = false
      for (const [root, options] of [...state.roots, ...state.transient]) {
        if (root !== target && (!options.subtree || !root.contains(target))) continue
        if (options.subtree && raw.removed?.length) {
          for (const handle of raw.removed) state.transient.set(wrap(handle), options)
          schedule(observer)
        }
        if (!options[raw.type]) continue
        if (raw.type === 'attributes' && options.attributeFilter &&
            (raw.namespace || !options.attributeFilter.includes(raw.name))) continue
        matched = true
        old ||= raw.type === 'attributes' ? options.attributeOldValue : options.characterDataOldValue
      }
      if (!matched) continue
      const previous = old ? (raw.oldText ? port.oldText(raw.oldText) : raw.oldValue ?? null) : null
      state.records.push(new MutationRecord(token, raw, target, previous))
      schedule(observer)
    }
  }
  function collect() {
    if (!registered.size || !port.changes) return
    for (const raw of port.changes()) {
      if (batch?.target === raw.target && raw.type === 'childList') {
        if (!batch.active) {
          batch.active = true
          batch.previous = raw.previous
          batch.next = raw.next
        }
        batch.added.push(...raw.added)
        batch.removed.push(...raw.removed)
      } else dispatch(raw)
    }
  }
  dom.collect = collect
  dom.replace = (target, action) => {
    if (!registered.size) return action()
    const parent = batch
    batch = { type: 'childList', target: id(target), added: [], removed: [] }
    try { return action() }
    finally {
      const replacement = batch
      batch = parent
      if (replacement.active) dispatch(replacement)
    }
  }
  // Schedule immediately, at the mutation's place among Promise reaction jobs.
  // Parser input has separate checkpoints, including nested document.write.
  for (const name of ['insert','remove','setText','setAttribute','setStyle','setProperty','parse']) {
    const native = port[name]
    if (native) port[name] = (...args) => { const result = native(...args); collect(); return result }
  }
  class MutationObserver {
    constructor(callback) {
      observers.set(this, { callback, records: [], roots: new Map(), transient: new Map() })
    }
    observe(root, options) {
      const { attributeFilter, attributeOldValue, characterDataOldValue } = options
      options.attributes ??= attributeFilter !== undefined || attributeOldValue !== undefined
      options.characterData ??= characterDataOldValue !== undefined
      if (!(options.childList || options.attributes || options.characterData) ||
          (!options.attributes && (attributeFilter || attributeOldValue)) ||
          (!options.characterData && characterDataOldValue)) throw new TypeError('Invalid MutationObserver options')
      if (!registered.size) port.resetChanges?.()
      else collect()
      const state = observers.get(this)
      const previous = state.roots.get(root)
      for (const [node, config] of state.transient) if (config === previous) state.transient.delete(node)
      state.roots.set(root, options)
      registered.add(this)
    }
    disconnect() {
      const state = observers.get(this)
      registered.delete(this)
      pending.delete(this)
      state.roots.clear()
      state.transient.clear()
      state.records = []
    }
    takeRecords() {
      collect()
      const state = observers.get(this)
      const snapshot = state.records
      state.records = []
      return snapshot
    }
  }
  Object.assign(globalThis, { MutationObserver, MutationRecord })
})
