import { readFileSync } from 'node:fs'
import { identifier } from '../../../../contracts/codegen/shared.mjs'
import { banner, definitions, key, pairs, q, result, targetSet } from './model.mjs'

function swiftType(c, t) {
  if (t.name) return c.nativeName + t.name
  if (t.kind === 'array') return `Array<${swiftType(c, t.value)}>`
  if (t.kind === 'nullable') return `Optional<${swiftType(c, t.value)}>`
  return { string: 'String', boolean: 'Bool', number: 'Double', void: 'Void', null: 'DomportNull' }[t.kind]
}

function declaration(c, t) {
  const name = swiftType(c, t)
  if (t.kind === 'enum') return `public enum ${name}: String, Sendable {
${t.values.map((s, i) => `    case value${i} = ${q(s)}`).join('\n')}
}

extension ${name}: Wire {
    fileprivate init(wire: DomportValue) throws {
        guard case .string(let raw) = wire, let value = Self(rawValue: raw) else { throw DecodeError.type }
        self = value
    }
    fileprivate func encodeWire() -> DomportValue { .string(rawValue) }
}`
  const fields = t.fields.map(f => {
    const type = swiftType(c, f.type)
    return { ...f, inner: type, value: f.optional ? `Optional<${type}>` : type }
  })
  const decode = fields.map(f => `        self.${f.name} = try ` + (f.optional ?
    `record[${q(f.name)}].map { try ${f.inner}(wire: $0) }` : `decode(record, ${q(f.name)}, as: ${f.inner}.self)`))
  const encode = fields.map(f => f.optional
    ? `        if let value = self.${f.name} { record[${q(f.name)}] = try encode(value) }`
    : `        record[${q(f.name)}] = try encode(self.${f.name})`)
  return `public struct ${name}: Sendable, Equatable {
${fields.map(f => `    public let ${f.name}: ${f.value}`).join('\n')}

    public init(${fields.map(f => `${f.name}: ${f.value}${f.optional ? ' = nil' : ''}`).join(', ')}) {
${fields.map(f => `        self.${f.name} = ${f.name}`).join('\n')}
    }
}

extension ${name}: Wire {
    fileprivate init(wire: DomportValue) throws {
        guard case .record(let record) = wire,
              Set(record.keys).isSubset(of: [${fields.map(f => q(f.name)).join(', ')}]) else {
            throw DecodeError.type
        }
${decode.join('\n')}
    }

    fileprivate func encodeWire() throws -> DomportValue {
        var record: [String: DomportValue] = [:]
${encode.join('\n')}
        return .record(record)
    }
}`
}

const method = (c, m) => identifier(key(c, m))
const variable = c => identifier(c.nativeName) + 'Implementation'

function api(c) {
  const methods = c.methods.map(m => {
    const args = m.args.map(a => `${a.name}: ${swiftType(c, a.type)}`).join(', ')
    return `    func ${m.name}(${args}) -> NativeResult<${swiftType(c, result(m))}>`
  })
  return [...definitions(c).map(t => declaration(c, t)), `@MainActor public protocol ${c.nativeName}Spec: AnyObject {
${methods.join('\n')}
}`].join('\n\n')
}

function register(c) {
  const instance = variable(c)
  return `    public func register${c.nativeName}(_ implementation: any ${c.nativeName}Spec) throws {
${c.testOnly ? '        guard allowTestProbes else { throw DomportRegistrationError.testOnly }\n' : ''}        guard ${instance} == nil else { throw DomportRegistrationError.duplicate }
        ${instance} = implementation
    }`
}

function dispatch(c, m) {
  const args = m.args.map((a, i) => `${a.name}: try ${swiftType(c, a.type)}(wire: arguments[${i}])`).join(', ')
  const encoder = result(m).kind === 'void' ? ' { _ in .void }' : '(encode)'
  const call = `return implementation.${m.name}(${args}).encoded${encoder}`
  return `        case .${method(c, m)}:
            guard let implementation = ${variable(c)} else { return .unavailable(.unsupported) }
            guard arguments.count == ${m.args.length} else { return .failed("domport.invalid_arguments") }
            ${m.args.length ? `do { ${call} }\n            catch { return .failed("domport.invalid_arguments") }` : call}`
}

export function swift(all) {
  const contracts = targetSet(all, 'ios'), entries = pairs(contracts)
  if (!entries.length) return null
  return banner + readFileSync(new URL('./templates/Wire.swift', import.meta.url), 'utf8') + `
${contracts.map(api).join('\n\n')}

public enum DomportMethod: String, Sendable, CaseIterable {
${entries.map(([c, m]) => `    case ${method(c, m)} = ${q(m.slot)}`).join('\n')}

    public var info: DomportMethodInfo {
        switch self {
${entries.map(([c, m]) => `        case .${method(c, m)}:
            return DomportMethodInfo(capability: ${q(c.id)}, major: ${c.major}, minor: ${c.minor},
                id: ${m.id}, scope: ${q(m.scope)}, thread: ${q(m.thread)}, testOnly: ${c.testOnly})`).join('\n')}
        }
    }
}

@MainActor public final class DomportExtensionRegistry {
    private let allowTestProbes: Bool
${contracts.map(c => `    private var ${variable(c)}: (any ${c.nativeName}Spec)?`).join('\n')}

    public init(allowTestProbes: Bool = false) {
        self.allowTestProbes = allowTestProbes
    }

${contracts.map(register).join('\n\n')}

    public var registeredMethods: [DomportMethod] {
        DomportMethod.allCases.filter { method in
            switch method {
${entries.map(([c, m]) => `            case .${method(c, m)}: return ${variable(c)} != nil`).join('\n')}
            }
        }
    }

    public func dispatch(_ method: DomportMethod, arguments: [DomportValue] = []) -> NativeResult<DomportValue> {
        switch method {
${entries.map(([c, m]) => dispatch(c, m)).join('\n')}
        }
    }
}
`
}
