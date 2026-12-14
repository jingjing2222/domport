import { readFileSync } from 'node:fs'
import { identifier } from '../../../../contracts/codegen/shared.mjs'
import { banner, definitions, key, pairs, q, result, targetSet } from './model.mjs'

const str = value => q(value, 'kt')
const method = (c, m) => identifier(key(c, m), 'snake').toUpperCase()
const variable = c => identifier(c.nativeName) + 'Implementation'

function kt(c, t) {
  if (t.name) return c.nativeName + t.name
  if (t.kind === 'array') return `List<${kt(c, t.value)}>`
  if (t.kind === 'nullable') return kt(c, t.value) + '?'
  return { string: 'String', boolean: 'Boolean', number: 'Double', void: 'Unit', null: 'DomportNull' }[t.kind]
}

function decode(c, t, value, depth = 0) {
  const v = 'item' + depth
  if (t.name) return `${kt(c, t)}.decodeWire(${value})`
  if (t.kind === 'array') return `${value}.array().map { ${v} -> ${decode(c, t.value, v, depth + 1)} }`
  if (t.kind === 'nullable') return `${value}.nullable { ${v} -> ${decode(c, t.value, v, depth + 1)} }`
  return `${value}.${t.kind === 'null' ? 'asNull' : t.kind}()`
}

function encode(t, value, depth = 0) {
  const v = 'item' + depth
  switch (t.kind) {
    case 'void': return 'DomportValue.Void'
    case 'null': return 'DomportValue.Null'
    case 'boolean': return `DomportValue.BooleanValue(${value})`
    case 'number': return `DomportValue.NumberValue(${value}.finite())`
    case 'string': return `DomportValue.StringValue(${value})`
    case 'array': return `DomportValue.ArrayValue(${value}.map { ${v} -> ${encode(t.value, v, depth + 1)} })`
    case 'nullable': return `${value}?.let { ${v} -> ${encode(t.value, v, depth + 1)} } ?: DomportValue.Null`
    default: return `${value}.encodeWire()`
  }
}

function declaration(c, t) {
  const name = kt(c, t)
  if (t.kind === 'enum') return `enum class ${name}(val wireValue: String) {
${t.values.map((s, i) => `    VALUE_${i}(${str(s)})`).join(',\n')};

    internal fun encodeWire() = DomportValue.StringValue(wireValue)
    companion object {
        internal fun decodeWire(value: DomportValue): ${name} =
            entries.firstOrNull { it.wireValue == value.string() } ?: invalid()
    }
}`
  const fields = t.fields.map(f => `    val ${f.name}: ` +
    (f.optional ? `DomportField<${kt(c, f.type)}> = DomportField.Missing` : kt(c, f.type)))
  const decodeFields = t.fields.map(f => {
    const val = f.optional ? `fields[${str(f.name)}]?.let { DomportField.Present(${decode(c, f.type, 'it')}) } ?: DomportField.Missing` :
      decode(c, f.type, `(fields[${str(f.name)}] ?: invalid())`)
    return `                ${f.name} = ${val}`
  })
  const encodeFields = t.fields.map(f => f.optional ?
    `        if (this.${f.name} is DomportField.Present) fields[${str(f.name)}] = ${encode(f.type, 'this.' + f.name + '.value')}` :
    `        fields[${str(f.name)}] = ${encode(f.type, 'this.' + f.name)}`)
  return `data class ${name}(
${fields.join(',\n')}
) {
    internal fun encodeWire(): DomportValue {
        val fields = linkedMapOf<String, DomportValue>()
${encodeFields.join('\n')}
        return DomportValue.Record(fields)
    }

    companion object {
        internal fun decodeWire(value: DomportValue): ${name} {
            val fields = value.record(${t.fields.map(f => str(f.name)).join(', ')})
            return ${name}(
${decodeFields.join(',\n')}
            )
        }
    }
}`
}

function api(c) {
  const methods = c.methods.map(m => {
    const args = m.args.map(a => `${a.name}: ${kt(c, a.type)}`).join(', ')
    return `    fun ${m.name}(${args}): NativeResult<${kt(c, result(m))}>`
  })
  return [...definitions(c).map(t => declaration(c, t)), `interface ${c.nativeName}Spec {
${methods.join('\n')}
}`].join('\n\n')
}

function register(c) {
  return `    fun register${c.nativeName}(implementation: ${c.nativeName}Spec) {
${c.testOnly ? '        check(allowTestProbes) { "Test registration disabled" }\n' : ''}        check(${variable(c)} == null) { "Duplicate registration" }
        ${variable(c)} = implementation
    }`
}

function dispatch(c, m) {
  const args = m.args.map((a, i) => decode(c, a.type, `arguments[${i}]`)).join(', ')
  return `            DomportMethod.${method(c, m)} -> {
                val impl = ${variable(c)} ?: return NativeResult.Unavailable(DomportUnavailable.UNSUPPORTED)
                if (arguments.size != ${m.args.length}) invalid()
                impl.${m.name}(${args}).encoded { ${encode(result(m), 'it')} }
            }`
}

export function kotlin(all) {
  const contracts = targetSet(all, 'android'), entries = pairs(contracts)
  if (!entries.length) return null
  return banner + readFileSync(new URL('./templates/Wire.kt', import.meta.url), 'utf8') + `
${contracts.map(api).join('\n\n')}

enum class DomportMethod(
    val capability: String, val major: Long, val minor: Long, val id: Long,
    val scope: String, val thread: String, val testOnly: Boolean, val slot: String,
) {
${entries.map(([c, m]) => `    ${method(c, m)}(${str(c.id)}, ${c.major}L, ${c.minor}L, ${m.id}L,
        ${str(m.scope)}, ${str(m.thread)}, ${c.testOnly}, ${str(m.slot)})`).join(',\n')}
}

/** Own and dispatch this registry on the Android UI thread. */
class DomportExtensionRegistry(private val allowTestProbes: Boolean = false) {
${contracts.map(c => `    private var ${variable(c)}: ${c.nativeName}Spec? = null`).join('\n')}

${contracts.map(register).join('\n\n')}

    val registeredMethods: List<DomportMethod>
        get() = DomportMethod.entries.filter {
            when (it) {
${entries.map(([c, m]) => `                DomportMethod.${method(c, m)} -> ${variable(c)} != null`).join('\n')}
            }
        }

    fun registerWithJni(surface: Long, generation: Long): Boolean {
        require(surface != 0L && generation != 0L)
        return DomportJni.registerMethods(surface, generation, this, registeredMethods.toTypedArray())
    }

    fun dispatch(method: DomportMethod, arguments: List<DomportValue> = emptyList()): NativeResult<DomportValue> {
        return try {
            when (method) {
${entries.map(([c, m]) => dispatch(c, m)).join('\n')}
            }
        } catch (_: InvalidValue) {
            NativeResult.Failed("domport.invalid_arguments")
        } catch (_: Exception) {
            NativeResult.Failed("domport.native_call")
        }
    }
}

// Loaded by the Android host. No library loading or calls during class init.
internal object DomportJni {
    @JvmStatic external fun registerMethods(
        surface: Long, generation: Long, registry: DomportExtensionRegistry, registered: Array<DomportMethod>
    ): Boolean
}
`
}
export const jniHeader = banner + `#ifndef DOMPORT_EXTENSION_JNI_H
#define DOMPORT_EXTENSION_JNI_H
#include <jni.h>
#ifdef __cplusplus
extern "C" {
#endif
JNIEXPORT jboolean JNICALL Java_dev_domport_generated_DomportJni_registerMethods(
    JNIEnv *env, jclass bridge, jlong surface, jlong generation, jobject registry, jobjectArray registered);
#ifdef __cplusplus
}
#endif
#endif
`
