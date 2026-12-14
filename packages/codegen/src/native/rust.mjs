import { readFileSync } from 'node:fs'
import { identifier } from '../../../../contracts/codegen/shared.mjs'
import { banner, key, pairs, q, result } from './model.mjs'

function schema(t) {
  switch (t.kind) {
    case 'record': return `Schema::Record(&[${t.fields.map(f =>
      `Field { name: ${q(f.name)}, optional: ${f.optional}, ty: ${schema(f.type)} }`).join(', ')}])`
    case 'enum': return `Schema::Enum(&[${t.values.map(s => q(s)).join(', ')}])`
    case 'array': case 'nullable': return `Schema::${identifier(t.kind, 'pascal')}(&${schema(t.value)})`
    default: return 'Schema::' + identifier(t.kind, 'pascal')
  }
}

export function rust(contracts) {
  const entries = pairs(contracts)
  const list = entries.map(([c, m]) => `    MethodSpec {
        key: MethodKey::${key(c, m)},
        capability: ${q(c.id)},
        major: ${c.major},
        minor: ${c.minor},
        id: ${m.id},
        scope: ${q(m.scope)},
        thread: ${q(m.thread)},
        slot: ${q(m.slot)},
        targets: &[${c.targets.map(s => q(s)).join(', ')}],
        test_only: ${c.testOnly},
        arguments: &[${m.args.map(a => schema(a.type)).join(', ')}],
        result: ${schema(result(m))},
    },`)
  const declarations = entries.map(([c, m]) => {
    const args = m.args.map((_, i) => `, arg${i}: &Value`).join('')
    return `    fn ${identifier(key(c, m), 'snake')}(&mut self${args}) -> Self::Output;`
  })
  const branches = entries.map(([c, m]) => {
    const args = m.args.map((_, i) => `&args[${i}]`).join(', ')
    return `        MethodKey::${key(c, m)} => handlers.${identifier(key(c, m), 'snake')}(${args}),`
  })
  return banner + readFileSync(new URL('./templates/wire.rs', import.meta.url), 'utf8') + `
#[derive(Clone, Copy, Debug, Hash, PartialEq, Eq)]
pub enum MethodKey {
${entries.map(([c, m]) => '    ' + key(c, m) + ',').join('\n')}
}

pub static METHODS: &[MethodSpec] = &[
${list.join('\n')}
];

pub trait Handlers {
    type Output;
${declarations.join('\n')}
}

/// The caller must verify generation, registered handle, permission and target.
/// Invalid argument shapes cannot reach a handler.
pub fn dispatch<H: Handlers>(
    handlers: &mut H,
    key: MethodKey,
    args: &[Value],
) -> Option<H::Output> {
    let method = METHODS.iter().find(|m| m.key == key)?;
    if !method.accepts(args) {
        return None;
    }
    Some(match key {
${branches.join('\n')}
    })
}
`
}
