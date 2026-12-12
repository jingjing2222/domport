import { banner, definitions, result } from './model.mjs'

function ts(type) {
  if (type.name) return type.name
  if (type.kind === 'nullable') return ts(type.value) + ' | null'
  if (type.kind === 'array') return 'ReadonlyArray<' + ts(type.value) + '>'
  return type.kind
}

function declaration(type) {
  if (type.kind === 'enum') return `export type ${type.name} = ${type.values.map(s => JSON.stringify(s)).join(' | ')}\n`
  const fields = type.fields.map(f => `  ${f.name}${f.optional ? '?' : ''}: ${ts(f.type)}`)
  return `export interface ${type.name} {\n${fields.join('\n')}\n}\n`
}

export function typescript(contract) {
  const methods = contract.methods.map(m => {
    const args = m.args.map(arg => `${arg.name}: ${ts(arg.type)}`).join(', ')
    return `  readonly ${m.name}: NativeMethod<[${args}], ${ts(result(m))}>`
  })
  return banner + `import type { NativeMethod } from '@domport/client'\n\n` +
    definitions(contract).map(declaration).join('\n') +
    `export declare const ${contract.clientName}: {\n${methods.join('\n')}\n}\n`
}

export function esm(c) {
  const methods = c.methods.map(m => {
    // A host supplies the lexical binding only for a trusted document. The
    // ordinary script and ES module paths both allow absent identifiers.
    const grant = `() => typeof ${m.slot} === 'undefined' ? undefined : ${m.slot}`
    return `  ${m.name}: nativeMethod(\n    ${grant},\n    ${JSON.stringify(m.args.map(a => a.type))}, ${JSON.stringify(result(m))},\n  ),`
  })
  return banner + `import { nativeMethod } from '@domport/client'\n\n` +
    `export const ${c.clientName} = Object.freeze({\n${methods.join('\n')}\n})\n`
}
