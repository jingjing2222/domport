import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { parse, validate } from 'webidl2'
import { diagnostic, identifier, stableJSON } from '../../../../contracts/codegen/shared.mjs'

const source = 'packages/codegen/src/webidl/dom.webidl'
const output = 'generated/webidl'
const primitives = new Set(['DOMString', 'USVString', 'ByteString', 'any', 'object', 'undefined', 'boolean',
  'byte', 'octet', 'short', 'unsigned short', 'long', 'unsigned long', 'long long', 'unsigned long long',
  'float', 'double', 'unrestricted float', 'unrestricted double'])

function fail(message, line = 1) {
  throw diagnostic('DP201', message, { file: source, line })
}

function literal(value) {
  switch (value.type) {
    case 'number': return Number(value.value)
    case 'string':
    case 'boolean': return value.value
    case 'null': return null
    case 'sequence': return []
    case 'dictionary': return {}
    default: fail('Unsupported IDL default ' + value.type)
  }
}

export function compile(text) {
  let ast
  try { ast = parse(text, { sourceName: source }) }
  catch (error) { fail(error.message, error.line) }
  const error = validate(ast).find(e => e.level === 'error')
  if (error) fail(error.message, error.line)
  const definitions = new Map()
  const symbols = new Set()
  function annotations(attrs, allowed) {
    for (const a of attrs ?? []) if (!allowed.includes(a.name)) fail('Unsupported extended attribute ' + a.name)
  }
  for (const d of ast) {
    if (d.type === 'includes') continue
    if (!['enum', 'callback', 'interface', 'interface mixin', 'dictionary'].includes(d.type) || d.partial) {
      fail('Unsupported declaration ' + d.type)
    }
    if (definitions.has(d.name)) fail('Duplicate declaration ' + d.name)
    annotations(d.extAttrs, d.type === 'interface' ? ['Exposed', 'Global'] : [])
    if (d.type === 'interface') {
      const name = identifier(d.name, 'camel')
      if (symbols.has(name)) fail('Ambiguous generated name ' + d.name)
      symbols.add(name)
      const exposure = d.extAttrs.find(a => a.name === 'Exposed')
      if (exposure?.rhs?.value !== 'Window') fail('Expected Window exposure for ' + d.name)
    }
    definitions.set(d.name, d)
  }

  for (const use of ast.filter(d => d.type === 'includes')) {
    if (definitions.get(use.target)?.type !== 'interface') fail('Unknown mixin target ' + use.target)
  }
  // Preserve the Web IDL conversion name in addition to the common Type
  // representation. In particular, a long and an unrestricted double differ.
  function type(idl, extra = []) {
    const inner = idl.idlType
    let result
    if (idl.union) result = { kind: 'union', members: inner.map(t => type(t)) }
    else if (idl.generic === 'sequence') result = { kind: 'array', value: type(inner[0]) }
    else if (idl.generic === 'Promise') result = { kind: 'promise', value: type(inner[0]) }
    else if (idl.generic) fail('Unsupported generic ' + idl.generic)
    else if (definitions.has(inner)) result = { kind: 'interface', name: inner }
    else if (!primitives.has(inner)) fail('Unknown Web IDL type ' + inner)
    else if (inner === 'undefined') result = { kind: 'void' }
    else if (inner === 'any' || inner === 'object') result = { kind: 'interface', name: inner }
    else result = { kind: inner.endsWith('String') ? 'string' : inner === 'boolean' ? 'boolean' : 'number', conversion: inner }
    for (const ext of [...(idl.extAttrs ?? []), ...extra]) {
      if (ext.name === 'LegacyNullToEmptyString' && result.conversion === 'DOMString') {
        result.nullToEmpty = true
        continue
      }
      if (!['Clamp', 'EnforceRange'].includes(ext.name) || result.kind !== 'number' || result.range ||
          /float|double/.test(result.conversion)) fail('Unsupported conversion ' + ext.name)
      result.range = ext.name
    }
    return idl.nullable ? { kind: 'nullable', value: result } : result
  }
  function field(arg) {
    return {
      name: arg.name,
      type: type(arg.idlType, arg.extAttrs),
      optional: arg.type === 'field' ? !arg.required : arg.optional,
      ...(arg.variadic && { variadic: true }),
      ...(arg.default && { default: literal(arg.default) }),
    }
  }
  function ordered(d) {
    return d.type === 'dictionary'
      ? [...d.members].sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
      : d.members
  }
  function inherited(d, parents = new Set()) {
    if (!d.inheritance) return []
    const parent = definitions.get(d.inheritance)
    if (parent?.type !== d.type || parents.has(d.name)) fail('Invalid inheritance for ' + d.name)
    return [...inherited(parent, parents.add(d.name)), ...ordered(parent)]
  }
  const types = Object.create(null)
  const interfaces = []
  for (const d of ast) {
    if (d.type === 'dictionary') {
      const fields = [...inherited(d), ...ordered(d)].map(field)
      if (new Set(fields.map(f => f.name)).size !== fields.length) fail('Duplicate dictionary field ' + d.name)
      types[d.name] = { fields }
    }
    if (d.type === 'enum') types[d.name] = { values: d.values.map(x => x.value) }
    if (d.type === 'callback') types[d.name] = { callback: true, args: d.arguments.map(field), returns: type(d.idlType) }
    if (d.type !== 'interface') continue
    inherited(d)
    const members = [...d.members]
    for (const use of ast.filter(node => node.type === 'includes' && node.target === d.name)) {
      const mixin = definitions.get(use.includes)
      if (mixin?.type !== 'interface mixin') fail('Unknown mixin ' + use.includes)
      members.push(...mixin.members)
    }
    const methods = new Map()
    const attributes = []
    for (const member of members) {
      if (member.special) fail('Unsupported special operation ' + member.special)
      annotations(member.extAttrs, member.type === 'attribute' ? ['SameObject', 'PutForwards', 'LegacyNullToEmptyString', 'Clamp', 'EnforceRange'] : [])
      const name = member.type === 'constructor' ? 'constructor' : member.name
      if (!name || attributes.some(a => a.name === name)) fail('Duplicate or anonymous member ' + d.name)
      if (member.type === 'attribute') {
        if (methods.has(name)) fail('Ambiguous member ' + name)
        const sameObject = member.extAttrs.some(attr => attr.name === 'SameObject')
        const forward = member.extAttrs.find(a => a.name === 'PutForwards')?.rhs?.value
        const conversion = type(member.idlType, member.extAttrs.filter(a => !['SameObject', 'PutForwards'].includes(a.name)))
        if (forward) {
          const target = definitions.get(conversion.name)
          if (!member.readonly || !target?.members?.some(m => m.type === 'attribute' && !m.readonly && m.name === forward)) {
            fail('Invalid forwarding target ' + name)
          }
        }
        attributes.push({ name, type: conversion, readonly: member.readonly, sameObject, forward })
      } else if (member.type === 'operation' || member.type === 'constructor') {
        const overloads = methods.get(name) ?? []
        const args = member.arguments.map(field)
        const returns = member.type === 'constructor' ? { kind: 'interface', name: d.name } : type(member.idlType)
        const signature = args.map(a => JSON.stringify(a.type)).join('|')
        if (overloads.some(op => op.signature === signature)) fail('Duplicate overload ' + name)
        overloads.push({ name, args, returns, signature })
        methods.set(name, overloads)
      } else fail('Unsupported interface member ' + member.type)
    }
    interfaces.push({ name: d.name, parent: d.inheritance, methods, attributes })
  }

  // Emit call sites separately so missing or unimplemented members fail at
  // realm creation. There is no runtime parser or user-chosen dispatch key.
  const lines = [
    '// Generated by @domport/codegen from ' + source + '.',
    '(function installWebIDL(factory) {',
    '  "use strict"',
    '  const bind = factory(' + JSON.stringify(types) + ')',
  ]
  const inventory = { format: 1, source, sha256: createHash('sha256').update(text).digest('hex'), interfaces: [] }
  for (const { name, parent, methods, attributes } of interfaces) {
    const symbol = identifier(name, 'camel') + 'Bindings'
    lines.push('  const ' + symbol + ' = bind(' + JSON.stringify(name) + ', ' + JSON.stringify(parent) + ')')
    const emit = (kind, ...args) => lines.push('  ' + symbol + '.' + kind + '(' + args.map(a => JSON.stringify(a)).join(', ') + ')')
    for (const a of attributes) emit('attribute', a.name, a.type, a.readonly, a.sameObject, ...(a.forward ? [a.forward] : []))
    for (const [key, ops] of methods) {
      const signatures = ops.map(({ args, returns }) => ({ args, returns }))
      if (key === 'constructor') emit('construct', signatures)
      else emit('operation', key, signatures)
    }
    inventory.interfaces.push({ name, parent, attributes: attributes.map(a => a.name), operations: [...methods.keys()] })
  }
  lines.push('})', '')
  return new Map([['bindings.js', lines.join('\n')], ['inventory.json', stableJSON(inventory)]])
}

export function generate({ root, check = false, args = [] }) {
  if (args.length) fail('Unexpected generator arguments')
  const files = compile(readFileSync(join(root, source), 'utf8'))
  const directory = join(root, output)
  for (const file of existsSync(directory) ? readdirSync(directory) : []) {
    if (!files.has(file)) fail('Unexpected generated output ' + file)
  }
  for (const [name, body] of files) {
    const path = join(directory, name)
    if (existsSync(path) && readFileSync(path, 'utf8') === body) continue
    if (check) fail('Outdated Web IDL output ' + name)
    mkdirSync(directory, { recursive: true })
    const temp = path + '.tmp-' + process.pid
    writeFileSync(temp, body, { flag: 'wx' })
    renameSync(temp, path)
  }
}
