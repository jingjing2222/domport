// The compiler supplies the signatures. Author calls use these wrappers,
// never the lexical Rust port. Conversions finish before a document borrow.
(function conversions(dom) {
  'use strict'
  const { ids, events, targets, brands } = dom
  const classes = Object.create(null)
  const { defineProperty: define, getOwnPropertyDescriptor: descriptor, getPrototypeOf } = Object
  const { apply, construct } = Reflect
  const has = Function.prototype.call.bind(Object.prototype.hasOwnProperty)
  const is = Function.prototype.call.bind(Function.prototype[Symbol.hasInstance])
  const object = v => (typeof v === 'object' && v !== null) || typeof v === 'function'
  const scalar = v => '' + (typeof v === 'symbol' ? fail('DOMString') : String(v))
  const fail = expected => { throw new TypeError('Expected ' + expected) }
  const widths = { byte: 8, octet: 8, short: 16, long: 32, 'long long': 64 }

  function numeric({ conversion: name, range }, value) {
    let v = +value
    if (name.endsWith('double') || name.endsWith('float')) {
      if (name.endsWith('float')) v = Math.fround(v)
      if (!name.startsWith('unrestricted') && !Number.isFinite(v)) fail('finite ' + name)
      return v
    }
    const unsigned = name.startsWith('unsigned ') || name === 'octet'
    const bits = widths[name.replace(/^unsigned /, '')]
    const modulo = 2 ** bits
    if (!range) {
      if (!Number.isFinite(v) || !v) return 0
      v = Math.trunc(v) % modulo
      if (v < 0) v += modulo
      return !unsigned && v >= modulo / 2 ? v - modulo : v || 0
    }
    const limit = bits === 64 ? Number.MAX_SAFE_INTEGER : (unsigned ? modulo : modulo / 2) - 1
    const low = unsigned ? 0 : bits === 64 ? -limit : -limit - 1
    if (range === 'Clamp') {
      v = Number.isNaN(v) ? 0 : Math.min(limit, Math.max(low, v))
      const floor = Math.floor(v)
      return v - floor === .5 ? floor + (floor & 1) : Math.round(v) || 0
    }
    v = Math.trunc(v)
    if (!(v >= low && v <= limit)) fail(name + ' in range')
    return v || 0
  }

  function branded(name, value) {
    const C = classes[name]
    if (!C || !object(value)) return false
    if (name === 'Window') return value === globalThis
    if (name === 'EventTarget') return targets.has(value)
    if (!is(C, value)) return false
    if (name === 'Attr' || (name === 'Node' && brands.Attr?.has(value))) return brands.Attr?.has(value)
    if (name === 'Node' || (classes.Node && is(classes.Node, C.prototype))) return ids.has(value) || value === document
    if (name === 'Event' || (classes.Event && is(classes.Event, C.prototype))) return events.has(value)
    if (brands[name]) return brands[name].has(value)
    if (classes.EventTarget && is(classes.EventTarget, C.prototype)) return targets.has(value)
    return true
  }

  return types => {
    function convert(t, v) {
      switch (t.kind) {
        case 'nullable': return v == null ? null : convert(t.value, v)
        case 'boolean': return !!v
        case 'number': return numeric(t, v)
        case 'string': {
          const text = t.nullToEmpty && v === null ? '' : scalar(v)
          if (t.conversion === 'ByteString' && /[^\x00-\xff]/.test(text)) fail('ByteString')
          if (t.conversion === 'USVString') return text.replace(/[\ud800-\udfff]/gu, '\ufffd')
          return text
        }
        case 'array': {
          if (!object(v) || typeof v[Symbol.iterator] !== 'function') fail('sequence')
          return Array.from(v, x => convert(t.value, x))
        }
        case 'promise': return Promise.resolve(v)
        case 'union': {
          const members = t.members
          const selected =
            members.find(m => m.kind === 'interface' && branded(m.name, v)) ??
            ((v == null || object(v)) && members.find(m => m.kind === 'interface' && types[m.name]?.fields) || undefined) ??
            members.find(m => m.kind === typeof v) ??
            members.find(m => m.kind === 'string') ??
            members.find(m => m.kind === 'number') ??
            members.find(m => m.kind === 'boolean')
          return convert(selected ?? fail('union member'), v)
        }
        case 'interface': {
          const name = t.name
          if (name === 'any') return v
          if (name === 'object') return object(v) ? v : fail('object')
          const definition = types[name]
          if (definition?.callback) return typeof v === 'function' ? v : fail(name)
          if (definition?.values) {
            const value = scalar(v)
            return definition.values.includes(value) ? value : fail(name)
          }
          if (definition?.fields) {
            if (v != null && !object(v)) fail(name)
            const result = Object.create(null)
            for (const field of definition.fields) {
              let value = v?.[field.name]
              if (value === undefined) {
                if (has(field, 'default')) value = field.default
                else if (field.optional) continue
                else fail(name + '.' + field.name)
              }
              result[field.name] = convert(field.type, value)
            }
            return result
          }
          // A same-origin frame node is a valid Node argument. Its native
          // ID belongs to another document, so leave local receiver checks
          // and native ID lookup separate from conversion.
          if (name === 'Node' && dom.linkedNode?.(v)) return v
          return branded(name, v) ? v : fail(name)
        }
        default: fail('supported Web IDL type')
      }
    }

    function arity(op) { return op.args.filter(a => !a.optional && !a.variadic).length }
    function argumentsFor(signatures, raw) {
      const count = raw.length
      const signature = signatures.find(s => arity(s) <= count && (s.args.length >= count || s.args.at(-1)?.variadic)) ??
        signatures.filter(s => arity(s) <= count).sort((a, b) => b.args.length - a.args.length)[0]
      if (!signature) fail('required arguments')
      const args = []
      for (const [index, arg] of signature.args.entries()) {
        if (arg.variadic) {
          for (let i = index; i < count; i++) args.push(convert(arg.type, raw[i]))
          break
        }
        let value = raw[index]
        if (arg.optional && value === undefined) {
          if (has(arg, 'default')) value = arg.default
          else {
            if (index < count) args.push(undefined)
            continue
          }
        }
        args.push(convert(arg.type, value))
      }
      return args
    }
    function describe(target, key, name, arities) {
      define(target, 'name', { value: name, configurable: true })
      define(target, 'length', { value: Math.min(...arities), configurable: true })
      return { value: target, configurable: true, enumerable: key !== 'constructor', writable: true }
    }
    return (name, parent) => {
      const C = classes[name] = globalThis[name]
      if (typeof C !== 'function') throw new Error('Missing Web IDL interface ' + name)
      const proto = C.prototype
      if (parent && getPrototypeOf(proto) !== globalThis[parent].prototype) throw new Error('Invalid inheritance ' + name)
      define(proto, Symbol.toStringTag, { configurable: true, value: name })
      function check(self) {
        if (!branded(name, self)) fail(name + ' receiver')
      }
      function member(key) {
        let ancestor = proto
        while (ancestor) {
          const found = descriptor(ancestor, key)
          if (found) return found
          ancestor = getPrototypeOf(ancestor)
        }
        throw new Error('Missing Web IDL implementation ' + name + '.' + key)
      }
      return {
        construct(signatures) {
          const proxy = new Proxy(C, {
            construct(base, raw, target) { return construct(base, argumentsFor(signatures, raw), target) }
          })
          define(proto, 'constructor', describe(proxy, 'constructor', name, signatures.map(arity)))
          globalThis[name] = proxy
        },
        operation(key, signatures) {
          const { value } = member(key)
          if (typeof value !== 'function') throw new Error('Missing Web IDL operation ' + name + '.' + key)
          const operation = { [key](...raw) {
            check(this)
            return apply(value, this, argumentsFor(signatures, raw))
          }}[key]
          define(proto, key, describe(operation, key, key, signatures.map(arity)))
        },
        attribute(key, type, readonly, sameObject, forward) {
          const { get, set } = member(key)
          if (!get || (!readonly && !set)) throw new Error('Missing Web IDL accessor ' + name + '.' + key)
          const cache = sameObject ? new WeakMap() : null
          const desc = {
            configurable: true, enumerable: true,
            get() {
              check(this)
              if (cache?.has(this)) return cache.get(this)
              const value = apply(get, this, [])
              cache?.set(this, value)
              return value
            }
          }
          if (forward) desc.set = function(value) { apply(desc.get, this, [])[forward] = value }
          else if (!readonly) desc.set = function(value) { check(this); apply(set, this, [convert(type, value)]) }
          define(proto, key, desc)
        }
      }
    }
  }
})
