import { readFileSync } from 'node:fs'
import ts from 'typescript'
import { diagnostic, identifier } from '../../../../contracts/codegen/shared.mjs'

// Only the in-memory specification, our result type and TypeScript's own
// standard library participate in type checking. Author code is never loaded.
const client = readFileSync(new URL('../../../client/index.d.ts', import.meta.url), 'utf8')
const options = {
  strict: true, noEmit: true, skipLibCheck: true, types: [],
  target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext,
  lib: ['lib.es2022.d.ts'], moduleResolution: ts.ModuleResolutionKind.Bundler,
}
const library = ts.getDefaultLibFilePath(options).replace(/[^/\\]+$/, '')
const libs = new Map()
function programFor(file, source) {
  const host = ts.createCompilerHost(options)
  const sdk = '/domport-client.d.ts'
  const allowed = new Map([[file, source], [sdk, client]])
  const isLib = path => path.startsWith(library) && /^lib\.[\w.-]+\.d\.ts$/.test(path.slice(library.length))
  const original = host.getSourceFile.bind(host)
  host.fileExists = path => allowed.has(path) || isLib(path)
  host.readFile = path => allowed.get(path) ?? (isLib(path) ? ts.sys.readFile(path) : undefined)
  host.getSourceFile = (path, ...rest) => {
    if (allowed.has(path)) return ts.createSourceFile(path, allowed.get(path), options.target, true)
    if (!isLib(path)) return undefined
    if (!libs.has(path)) libs.set(path, original(path, ...rest))
    return libs.get(path)
  }
  host.resolveModuleNames = names => names.map(name => name === '@domport/client'
    ? { resolvedFileName: sdk, extension: ts.Extension.Dts } : undefined)
  return ts.createProgram([file], options, host)
}

const badName = new Set(('arguments eval constructor prototype __proto__ then toString valueOf hasOwnProperty ' +
  'class function return true false null undefined delete while do for private public interface let const var ' +
  'if else break this super static in is as typealias where new default export import switch case enum ' +
  'throw try catch throws rethrows init protocol struct extension self associatedtype operator func deinit ' +
  'val fun when package object continue typeof guard defer repeat nil async await').split(' '))

function fail(node, reason, code = 'DP100') {
  const file = node.getSourceFile()
  const { line, character } = file.getLineAndCharacterOfPosition(node.getStart())
  throw diagnostic(code, reason, { file: file.fileName.slice(1), line: line + 1, column: character + 1 })
}

function cleanName(node) {
  if (!node || !ts.isIdentifier(node) || !/^[A-Za-z][A-Za-z0-9_]*$/.test(node.text) || badName.has(node.text)) {
    fail(node, 'Expected a portable, non-reserved identifier')
  }
  return node.text
}

function tags(node, allowed) {
  const result = new Map()
  for (const tag of ts.getJSDocTags(node)) {
    const key = tag.tagName.text
    if (!allowed.includes(key) || result.has(key)) fail(tag, `Unexpected or repeated @${key}`)
    if (tag.comment !== undefined && typeof tag.comment !== 'string') fail(tag, 'Expected a plain annotation')
    result.set(key, tag.comment?.trim() ?? '')
  }
  return result
}

function integer(node, name, text, min = 1) {
  if (!/^(0|[1-9]\d*)$/.test(text) || Number(text) < min || Number(text) > 0xffffffff) {
    fail(node, `Invalid @${name}, expected a u32 >= ${min}`)
  }
  return Number(text)
}

function expectName(node, name) {
  if (!ts.isTypeReferenceNode(node) || !ts.isIdentifier(node.typeName) ||
      node.typeName.text !== name || node.typeArguments?.length !== 1) {
    fail(node, 'Expected Promise<NativeResult<T>>')
  }
  return node.typeArguments[0]
}

function unique(node, set, key, label) {
  if (set.has(key)) fail(node, `Duplicate ${label} ${key}`, 'DP101')
  set.add(key)
}

const primitive = new Map([
  [ts.SyntaxKind.StringKeyword, 'string'], [ts.SyntaxKind.BooleanKeyword, 'boolean'],
  [ts.SyntaxKind.NumberKeyword, 'number'],
])
const isNull = t => ts.isLiteralTypeNode(t) && t.literal.kind === ts.SyntaxKind.NullKeyword
const isStringLiteral = t => ts.isLiteralTypeNode(t) && ts.isStringLiteral(t.literal)

export function analyze({ path, source, entry, packageName }) {
  const file = '/' + path
  const program = programFor(file, source)
  const sf = program.getSourceFile(file)
  const checker = program.getTypeChecker()
  const syntax = program.getSyntacticDiagnostics(sf)[0]
  if (syntax) fail(sf, ts.flattenDiagnosticMessageText(syntax.messageText, '\n'))
  if (sf.referencedFiles.length || sf.typeReferenceDirectives.length || sf.libReferenceDirectives.length ||
    sf.hasNoDefaultLib || /@ts-(?:ignore|expect-error|nocheck)/.test(source)) {
    fail(sf, 'References and compiler directives are not part of the contract grammar')
  }
  let capability, imported = false
  const types = new Map()
  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt)) {
      const clause = stmt.importClause
      const bindings = clause?.namedBindings
      if (imported || !clause?.isTypeOnly || clause.name || !bindings || !ts.isNamedImports(bindings) ||
        stmt.moduleSpecifier.text !== '@domport/client' || bindings.elements.length !== 1 ||
        bindings.elements[0].name.text !== 'NativeResult' || bindings.elements[0].propertyName || stmt.attributes) {
        fail(stmt, 'Only import type { NativeResult } from @domport/client is supported')
      }
      imported = true
      continue
    }
    if (!ts.isInterfaceDeclaration(stmt) && !ts.isTypeAliasDeclaration(stmt)) {
      fail(stmt, 'Only type aliases and interfaces are allowed. Runtime declarations are forbidden.')
    }
    if (stmt.heritageClauses || stmt.typeParameters || stmt.modifiers?.some(m => m.kind !== ts.SyntaxKind.ExportKeyword)) {
      fail(stmt, 'Generic, ambient and inherited declarations are not supported')
    }
    const name = cleanName(stmt.name)
    if (['NativeResult', 'Array', 'ReadonlyArray', 'Promise'].includes(name) || types.has(name)) {
      fail(stmt, 'Reserved or duplicate type ' + name, 'DP101')
    }
    types.set(name, stmt)
    if (ts.getJSDocTags(stmt).some(t => t.tagName.text === 'capability')) {
      if (capability || !ts.isInterfaceDeclaration(stmt) ||
          !stmt.modifiers?.some(m => m.kind === ts.SyntaxKind.ExportKeyword)) {
        fail(stmt, 'Expected a single exported capability interface')
      }
      capability = stmt
    }
  }
  if (!capability || !imported) fail(sf, 'Missing exported @capability or NativeResult type import')
  const meta = tags(capability, ['capability', 'major', 'minor', 'targets', 'testOnly'])
  const id = meta.get('capability')
  if (!/^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)+$/.test(id)) fail(capability, 'Invalid capability ID')
  const major = integer(capability, 'major', meta.get('major'))
  const minor = integer(capability, 'minor', meta.get('minor') ?? '0', 0)
  const targets = meta.get('targets')?.split(/[,\s]+/) ?? []
  if (!targets.length || targets.length !== new Set(targets).size || targets.some(t => !['ios', 'android'].includes(t))) {
    fail(capability, 'Expected unique @targets ios and/or android')
  }
  if (meta.get('testOnly')) fail(capability, '@testOnly takes no value')
  const name = cleanName(capability.name)
  const clientName = identifier(name)
  if (badName.has(clientName)) fail(capability.name, 'Invalid client name')
  const nativeName = identifier(id.replace(/^domport\./, ''), 'pascal')
  const used = new Set()
  const active = new Set()
  const named = new Map()
  const definitions = new Map()
  function define(node, shape) {
    if (definitions.has(shape.name)) fail(node, 'Conflicting native type name ' + shape.name)
    definitions.set(shape.name, shape)
    return shape
  }
  function record(node, typeName) {
    const seen = new Set()
    const fields = node.members.map(f => {
      if (!ts.isPropertySignature(f) || !f.type ||
          f.modifiers?.some(m => m.kind !== ts.SyntaxKind.ReadonlyKeyword) || f.initializer) {
        fail(f, 'Records require named data fields with explicit types')
      }
      const field = cleanName(f.name)
      unique(f, seen, field, 'field')
      return { name: field, optional: !!f.questionToken, type: parse(f.type, typeName + identifier(field, 'pascal')) }
    })
    if (!fields.length) fail(node, 'Empty records are not supported')
    return define(node, { kind: 'record', name: typeName, fields })
  }
  function resolve(node, declaration) {
    if (active.has(declaration)) fail(node, 'Recursive contract types are not supported')
    if (named.has(declaration)) return named.get(declaration)
    active.add(declaration)
    used.add(declaration)
    const typeName = identifier(cleanName(declaration.name), 'pascal')
    const type = ts.isInterfaceDeclaration(declaration)
      ? record(declaration, typeName) : parse(declaration.type, typeName)
    named.set(declaration, type)
    active.delete(declaration)
    return type
  }
  function parse(node, suggest) {
    if (primitive.has(node.kind)) return { kind: primitive.get(node.kind) }
    if (isNull(node)) return { kind: 'null' }
    if (ts.isParenthesizedTypeNode(node)) return parse(node.type, suggest)
    if (ts.isTypeLiteralNode(node)) return record(node, suggest)
    if (ts.isArrayTypeNode(node)) return { kind: 'array', value: parse(node.elementType, suggest + 'Item') }
    if (ts.isTypeOperatorNode(node) && node.operator === ts.SyntaxKind.ReadonlyKeyword && ts.isArrayTypeNode(node.type)) {
      return parse(node.type, suggest)
    }
    if (ts.isTypeReferenceNode(node) && ts.isIdentifier(node.typeName)) {
      const key = node.typeName.text
      if (['Array', 'ReadonlyArray'].includes(key) && node.typeArguments?.length === 1) {
        return { kind: 'array', value: parse(node.typeArguments[0], suggest + 'Item') }
      }
      const symbol = checker.getSymbolAtLocation(node.typeName)
      const declaration = types.get(key)
      if (!node.typeArguments && declaration && declaration !== capability &&
          symbol?.declarations?.length === 1 && symbol.declarations[0] === declaration) {
        return resolve(node, declaration)
      }
      fail(node, 'Unknown or generic type ' + key)
    }
    if (ts.isUnionTypeNode(node) || isStringLiteral(node)) {
      const parts = ts.isUnionTypeNode(node) ? node.types : [node]
      const values = parts.filter(t => !isNull(t))
      if (parts.length - values.length > 1 || !values.length) fail(node, 'Invalid nullable union')
      let shape
      if (values.every(isStringLiteral)) {
        const labels = values.map(v => v.literal.text)
        if (new Set(labels).size !== labels.length || labels.some(s => !s.isWellFormed())) {
          fail(node, 'String enum values must be unique Unicode strings')
        }
        shape = define(node, { kind: 'enum', name: suggest, values: labels })
      } else if (values.length === 1) {
        shape = parse(values[0], suggest)
      } else {
        fail(node, 'Only string enums and explicit null unions are supported')
      }
      return parts.length !== values.length ? { kind: 'nullable', value: shape } : shape
    }
    fail(node, 'Unsupported type ' + node.getText().slice(0, 72))
  }
  const methodNames = new Set(), methodIds = new Set()
  const methods = capability.members.map(m => {
    if (!ts.isMethodSignature(m) || m.typeParameters || m.questionToken || m.modifiers || !m.type) {
      fail(m, 'Expected a non-generic method with an explicit result')
    }
    const methodName = cleanName(m.name)
    unique(m, methodNames, identifier(methodName, 'snake'), 'method or overload')
    const annotation = tags(m, ['methodId', 'thread', 'scope'])
    const methodId = integer(m, 'methodId', annotation.get('methodId'))
    unique(m, methodIds, methodId, 'method ID')
    const thread = annotation.get('thread')
    if (thread !== 'ui') fail(m, 'This ABI requires @thread ui')
    const scope = annotation.get('scope')
    if (!scope || !/^[a-z][a-z0-9.-]*$/.test(scope)) fail(m, 'Invalid @scope')
    const argsSeen = new Set()
    const base = identifier(methodName, 'pascal')
    const args = m.parameters.map(p => {
      if (!p.type || p.initializer || p.modifiers || p.dotDotDotToken || p.questionToken) {
        fail(p, 'Parameters require an explicit non-optional type')
      }
      const arg = cleanName(p.name)
      unique(p, argsSeen, arg, 'parameter')
      return { name: arg, type: parse(p.type, base + identifier(arg, 'pascal')), optional: false }
    })
    const output = expectName(expectName(m.type, 'Promise'), 'NativeResult')
    const result = output.kind === ts.SyntaxKind.VoidKeyword ? { kind: 'void' } : parse(output, base + 'Output')
    const returns = { kind: 'promise', value: { kind: 'result', value: result } }
    const slot = `__dp_${identifier(id, 'snake')}_v${major}_m${methodId}`
    return { name: methodName, id: methodId, thread, scope, args, returns, slot }
  })
  if (methods.length === 0) fail(capability, 'A capability must declare a method')
  for (const declaration of types.values()) {
    if (declaration !== capability && !used.has(declaration)) fail(declaration, 'Unused type declaration')
  }
  const issue = program.getSemanticDiagnostics(sf)[0]
  if (issue) {
    const loc = sf.getLineAndCharacterOfPosition(issue.start ?? 0)
    throw diagnostic('DP102', ts.flattenDiagnosticMessageText(issue.messageText, '\n'),
      { file: path, line: loc.line + 1, column: loc.character + 1 })
  }
  return {
    id, major, minor, targets, testOnly: meta.has('testOnly'), nativeName, clientName,
    package: packageName, entry, source: path, methods: methods.sort((a, b) => a.id - b.id),
  }
}

export function analyzeAll(inputs) {
  const ids = new Set(), names = new Set(), slots = new Set(), entries = new Set()
  const contracts = inputs.map(analyze)
  for (const c of contracts) {
    for (const [set, key] of [[ids, c.id], [names, c.nativeName], [entries, c.package + c.entry],
      ...c.methods.map(m => [slots, m.slot])]) {
      if (set.has(key)) throw diagnostic('DP101', 'Duplicate capability, normalized symbol or entry ' + key, { file: c.source })
      set.add(key)
    }
  }
  return contracts.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
}
