(function structuredData(isProxy, denied, fail) {
  'use strict'
  // The transport only sees dense arrays of data. Never execute accessors on
  // the receiving thread. A reference is a one-element array indexing records.
  const typed = Object.getPrototypeOf(Uint8Array.prototype)
  const getter = (proto, name) => Function.call.bind(Object.getOwnPropertyDescriptor(proto, name).get)
  const Bytes = Uint8Array, Clock = Date, Pattern = RegExp
  const timestamp = Function.call.bind(Clock.prototype.getTime)
  const patternSource = getter(Pattern.prototype,'source')
  const flags = Object.entries({hasIndices:'d',global:'g',ignoreCase:'i',multiline:'m',
    dotAll:'s',unicode:'u',unicodeSets:'v',sticky:'y'})
    .filter(([name]) => Object.hasOwn(Pattern.prototype,name))
    .map(([name,flag]) => [getter(Pattern.prototype,name),flag])
  const viewName = getter(typed, Symbol.toStringTag)
  const viewBuffer = getter(typed, 'buffer')
  const viewOffset = getter(typed, 'byteOffset')
  const viewLength = getter(typed, 'length')
  const dataBuffer = getter(DataView.prototype, 'buffer')
  const dataOffset = getter(DataView.prototype, 'byteOffset')
  const dataLength = getter(DataView.prototype, 'byteLength')
  const views = new Map()
  for (const key of ['Int8','Uint8','Uint8Clamped','Int16','Uint16','Int32','Uint32',
    'Float16','Float32','Float64','BigInt64','BigUint64']) {
    const C = globalThis[key+'Array']
    if (C) views.set(C.name, C)
  }
  const errors = new Map([Error, TypeError, RangeError, URIError, EvalError, ReferenceError, SyntaxError]
    .map(C => [C.name, C]))
  function write(value) {
    const seen = new Map(), records = []
    function capture(item) {
      if (typeof item === 'function' || typeof item === 'symbol') fail()
      if (item === null || typeof item !== 'object') return item
      if (seen.has(item)) return seen.get(item)
      if (isProxy(item) || denied(item) || item instanceof Symbol || item instanceof Promise ||
          item instanceof WeakMap || item instanceof WeakSet ||
          (typeof WeakRef !== 'undefined' && item instanceof WeakRef) ||
          (typeof SharedArrayBuffer !== 'undefined' && item instanceof SharedArrayBuffer)) fail()
      const ref = [records.length]
      seen.set(item, ref)
      const record = []
      records.push(record)
      // Use native internal values for wrappers. Their own expando
      // properties (including a user valueOf) do not participate.
      if (item instanceof Number || item instanceof Boolean || item instanceof String ||
          item instanceof BigInt) {
        record.push('native', item)
      } else if (item instanceof Clock) {
        record.push('native',new Clock(timestamp(item)))
      } else if (item instanceof Pattern) {
        const options = flags.map(([test,flag])=>test(item) ? flag : '').join('')
        record.push('native',new Pattern(patternSource(item),options))
      } else if (item instanceof ArrayBuffer) {
        // Slice consults user constructor/species. Copy the bytes with the
        // captured intrinsic and preserve this snapshot for all later views.
        try { record.push('native', viewBuffer(new Bytes(new Bytes(item)))) }
        catch { fail() }
      } else if (ArrayBuffer.isView(item)) {
        if (item instanceof DataView) {
          record.push('view', 'DataView', capture(dataBuffer(item)), dataOffset(item), dataLength(item))
        } else {
          record.push('view', viewName(item), capture(viewBuffer(item)), viewOffset(item), viewLength(item))
        }
      } else if (item instanceof Map) {
        const entries = Array.from(Map.prototype.entries.call(item))
        record.push('map', entries.map(([k,v]) => [capture(k),capture(v)]))
      } else if (item instanceof Set) {
        const entries = Array.from(Set.prototype.values.call(item))
        record.push('set', entries.map(capture))
      } else if (item instanceof Error) {
        const name = item.name
        const message = Object.getOwnPropertyDescriptor(item,'message')
        const cause = Object.getOwnPropertyDescriptor(item,'cause')
        record.push('error', errors.has(name) ? name : 'Error',
          message && Object.hasOwn(message,'value') ? String(message.value) : undefined,
          !!cause && Object.hasOwn(cause,'value'), capture(cause?.value))
      } else {
        const props = []
        record.push('plain', Array.isArray(item) ? item.length : null, props)
        for (const key of Object.keys(item)) {
          if (Object.hasOwn(item,key)) props.push([key, capture(item[key])])
        }
      }
      return ref
    }
    return [capture(value), records]
  }
  function read([root, records]) {
    const seen = new Map()
    function restore(ref) {
      if (!Array.isArray(ref)) return ref
      const i = ref[0]
      if (seen.has(i)) return seen.get(i)
      const [type,a,b,c,d] = records[i]
      let value
      if (type === 'native') value = a
      else if (type === 'view') {
        const View = a === 'DataView' ? DataView : views.get(a)
        value = new View(restore(b), c, d)
      } else if (type === 'map') value = new Map()
      else if (type === 'set') value = new Set()
      else if (type === 'error') value = new (errors.get(a))(b)
      else if (type === 'plain') value = a === null ? {} : new Array(a)
      else fail()
      seen.set(i, value)
      if (type === 'map') for (const [k,v] of a) value.set(restore(k), restore(v))
      if (type === 'set') for (const item of a) value.add(restore(item))
      if (type === 'error' && c) Object.defineProperty(value,'cause',
        {value:restore(d),writable:true,configurable:true})
      if (type === 'plain') for (const [key,item] of b) Object.defineProperty(value, key,
        {value:restore(item),writable:true,enumerable:true,configurable:true})
      return value
    }
    return restore(root)
  }
  function deliver(value, transport) {
    // A user getter exception propagates with its original identity.
    const packet = write(value)
    try { return transport(packet) }
    catch (error) {
      if (typeof DOMException === 'function' && error instanceof DOMException) throw error
      fail()
    }
  }
  return { read, deliver }
})
