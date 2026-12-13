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
  let creationOrder = 0
  let queued = false
  let batch = null

  class MutationRecord {
    constructor(secret, raw, target, oldValue, resolve=wrap) {
      if (secret !== token) throw new TypeError('Illegal constructor')
      const added = (raw.added ?? []).map(resolve)
      const removed = (raw.removed ?? []).map(resolve)
      records.set(this, {
        type: raw.type, target, oldValue,
        addedNodes: list(() => added),
        removedNodes: list(() => removed),
        previousSibling: resolve(raw.previous), nextSibling: resolve(raw.next),
        attributeName: raw.name ?? null, attributeNamespace: raw.namespace ?? null
      })
    }
  }
  for (const key of ['type','target','oldValue','addedNodes','removedNodes','previousSibling','nextSibling','attributeName','attributeNamespace']) {
    Object.defineProperty(MutationRecord.prototype, key, { configurable: true, get() { return records.get(this)[key] } })
  }
  function notify() {
    queued = false
    // Observers can be registered and receive their first records in any
    // order. Notify the current snapshot in construction order.
    const delivery = [...pending].sort((a,b) => observers.get(a).order - observers.get(b).order)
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
  function dispatch(raw, parents) {
    const target = wrap(raw.target)
    // Native parser and host changes can accumulate between checkpoints.
    // Inspect the parent edges valid at the time of this record.
    let ancestors
    function within(root) {
      if (!ancestors) {
        ancestors = new Set()
        let here = raw.target
        while (here && !ancestors.has(here)) {
          ancestors.add(here)
          here = parents?.has(here) ? parents.get(here) : port.parent(here)
        }
      }
      return ancestors.has(id(root))
    }
    for (const observer of registered) {
      const state = observers.get(observer)
      let matched = false, old = false
      for (const [root, options] of [...state.roots, ...state.transient]) {
        if (root !== target && (!options.subtree || !within(root))) continue
        if (options.subtree && raw.removed?.length) {
          for (const handle of raw.removed) state.transient.add([wrap(handle), options])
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
    if (!port.changes) return
    if (!registered.size) {
      dom.relink(port.moved())
      return port.retireChanges()
    }
    // Same-origin iframe observers consume a separate, generation-scoped
    // cursor. Node IDs cannot alias a node with the same ID in the parent.
    for (const observer of registered) {
      const state=observers.get(observer)
      for (const [root,watch] of state.linked) {
        const {node,call,options}=watch
        const filter=JSON.stringify([watch.sequence,!!options.subtree,!!options.attributeOldValue,!!options.characterDataOldValue])
        let result
        try { result=call('changes',filter) }
        catch {state.linked.delete(root);continue}
        watch.sequence=result[0]
        for (const raw of result[1]) {
          if (!options[raw.type]) continue
          if (raw.type==='attributes' && options.attributeFilter &&
              (raw.namespace || !options.attributeFilter.includes(raw.name))) continue
          state.records.push(new MutationRecord(token,raw,node(raw.target),raw.oldValue??null,node))
          schedule(observer)
        }
      }
    }
    const changes = port.changes()
    // Unchanged edges can be read directly. Seed the others from the first
    // edit to each edge, then replay the journal in chronological order.
    const parents = new Map()
    const retained = batch?.retained ?? []
    for (const raw of changes) {
      if (raw.type !== 'childList') continue
      dom.relink(raw.removed, retained)
      dom.relink(raw.added)
      for (const handle of raw.removed) if (!parents.has(handle)) parents.set(handle, raw.target)
      for (const handle of raw.added) if (!parents.has(handle)) parents.set(handle, 0)
    }
    for (const raw of changes) {
      if (batch?.target === raw.target && raw.type === 'childList') {
        if (!batch.active) {
          batch.active = true
          batch.previous = raw.previous
          batch.next = raw.next
        }
        batch.added.push(...raw.added)
        batch.removed.push(...raw.removed)
      } else dispatch(raw, parents)
      if (raw.type === 'childList') {
        for (const handle of raw.removed) parents.set(handle, 0)
        for (const handle of raw.added) parents.set(handle, raw.target)
      }
    }
    // Matching records and transient observers now own their references.
    // A replacement assembles one record across several native calls.
    if (!batch) retained.length = 0
    port.retireChanges?.()
  }
  dom.collect = () => {
    dom.collectImages?.()
    collect()
  }
  dom.replace = (target, action) => {
    if (!registered.size) return action()
    const parent = batch
    batch = { type: 'childList', target: id(target), added: [], removed: [], retained: parent?.retained ?? [] }
    try { return action() }
    finally {
      const replacement = batch
      batch = parent
      if (replacement.active) dispatch(replacement)
      if (!parent) replacement.retained.length = 0
    }
  }
  // Schedule immediately, at the mutation's place among Promise reaction jobs.
  // Parser input has separate checkpoints, including nested document.write.
  for (const name of ['insert','remove','setText','setAttribute','setAttributeNS','setStyle','setCssText','setProperty','parse']) {
    const native = port[name]
    if (native) port[name] = (...args) => {
      // The base DocumentPort can supply just the tree operations. Keep
      // wrappers reachable across those edits without an observer journal.
      let moved
      if (!port.changes) {
        if (name === 'setText') moved = port.children(args[0])
        else if (name === 'insert' && port.kind(args[1]) === 11) moved = port.children(args[1])
        else if (name === 'insert' || name === 'remove') moved = [args[1]]
      }
      const result = native(...args)
      if (moved) dom.relink(moved)
      collect()
      return result
    }
  }
  class MutationObserver {
    constructor(callback) {
      observers.set(this, { callback, order: ++creationOrder, records: [], roots: new Map(), linked:new Map(), transient: new Set() })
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
      const linked=dom.linkedNode?.(root)
      if (linked) {
        state.linked.set(root,{...linked,options,sequence:linked.call('version')})
        registered.add(this)
        return
      }
      const previous = state.roots.get(root)
      for (const entry of state.transient) if (entry[1] === previous) state.transient.delete(entry)
      state.roots.set(root, options)
      registered.add(this)
    }
    disconnect() {
      const state = observers.get(this)
      registered.delete(this)
      pending.delete(this)
      state.roots.clear()
      state.linked.clear()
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
