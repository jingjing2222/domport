// Internal helper used by generated ESM. The resolver captures one lexical
// grant. It never accepts a capability name, registry or document identifier.
const unavailable = reason => ({ status: 'unavailable', reason })
const failed = code => ({ status: 'failed', code })
const own = (object, name) => Object.prototype.hasOwnProperty.call(object, name)

function valid(type, value) {
  switch (type.kind) {
    case 'void': return value === undefined
    case 'null': return value === null
    case 'boolean': return typeof value === 'boolean'
    case 'string': return typeof value === 'string'
    case 'number': return Number.isFinite(value)
    case 'enum': return type.values.includes(value)
    case 'nullable': return value === null || valid(type.value, value)
    case 'array': {
      if (!Array.isArray(value)) return false
      for (let i = 0; i < value.length; i++) {
        const d = Object.getOwnPropertyDescriptor(value, i)
        if (!d || !own(d, 'value') || !valid(type.value, d.value)) return false
      }
      return true
    }
    case 'record': {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return false
      const proto = Object.getPrototypeOf(value)
      if (proto !== Object.prototype && proto !== null) return false
      if (Reflect.ownKeys(value).some(k => !type.fields.some(f => f.name === k))) return false
      return type.fields.every(field => {
        const d = Object.getOwnPropertyDescriptor(value, field.name)
        return d ? own(d, 'value') && valid(field.type, d.value) : field.optional
      })
    }
    default: return false
  }
}

function normalize(result, type) {
  switch (result?.status) {
    case 'ok':
      if (valid(type, result.value)) return { status: 'ok', value: result.value }
      break
    case 'unavailable':
      if (['unsupported', 'incompatible'].includes(result.reason)) return unavailable(result.reason)
      break
    case 'denied':
      if (['permission', 'policy'].includes(result.reason)) return { status: 'denied', reason: result.reason }
      break
    case 'cancelled': return { status: 'cancelled' }
    case 'failed':
      if (typeof result.code === 'string' && /^[a-zA-Z][a-zA-Z0-9_.-]{0,95}$/.test(result.code)) return failed(result.code)
      break
  }
  return failed('domport.invalid_result')
}

export function nativeMethod(resolve, args, result) {
  const invoke = async (...values) => {
    if (args.length !== values.length || !args.every((type, i) => valid(type, values[i]))) {
      throw new TypeError('Invalid native arguments')
    }
    try {
      const grant = resolve()
      if (grant == null) return unavailable('unsupported')
      if (typeof grant !== 'function' || typeof grant.isSupported !== 'function') return unavailable('incompatible')
      // Never cache a grant or merge requests. The host rechecks authority on
      // every invocation, including invocations after a support query.
      return normalize(await grant(...values), result)
    } catch {
      return failed('domport.native_call')
    }
  }
  invoke.isSupported = () => {
    try {
      const grant = resolve()
      return typeof grant === 'function' && grant.isSupported?.() === true
    } catch {
      return false
    }
  }
  return Object.freeze(invoke)
}
