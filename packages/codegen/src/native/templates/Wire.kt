package dev.domport.generated

enum class DomportUnavailable { UNSUPPORTED, INCOMPATIBLE }
enum class DomportDenial { PERMISSION, POLICY }

sealed class NativeResult<out T> {
    data class Ok<T>(val value: T) : NativeResult<T>()
    data class Unavailable(val reason: DomportUnavailable) : NativeResult<Nothing>()
    data class Denied(val reason: DomportDenial) : NativeResult<Nothing>()
    data object Cancelled : NativeResult<Nothing>()
    data class Failed(val code: String) : NativeResult<Nothing>()
}

sealed class DomportValue {
    data object Void : DomportValue()
    data object Null : DomportValue()
    data class BooleanValue(val value: Boolean) : DomportValue()
    data class NumberValue(val value: Double) : DomportValue()
    data class StringValue(val value: String) : DomportValue()
    data class ArrayValue(val values: List<DomportValue>) : DomportValue()
    data class Record(val fields: Map<String, DomportValue>) : DomportValue()
}

// Presence is independent of a nullable field's value.
sealed class DomportField<out T> {
    data object Missing : DomportField<Nothing>()
    data class Present<T>(val value: T) : DomportField<T>()
}
data object DomportNull

internal class InvalidValue : IllegalArgumentException()
private fun invalid(): Nothing = throw InvalidValue()
private fun Double.finite(): Double = if (isFinite()) this else invalid()
private fun DomportValue.string() = (this as? DomportValue.StringValue)?.value ?: invalid()
private fun DomportValue.boolean() = (this as? DomportValue.BooleanValue)?.value ?: invalid()
private fun DomportValue.number() = (this as? DomportValue.NumberValue)?.value?.finite() ?: invalid()
private fun DomportValue.asNull() = if (this == DomportValue.Null) DomportNull else invalid()
private fun DomportValue.array() = (this as? DomportValue.ArrayValue)?.values ?: invalid()
private fun DomportValue.record(vararg names: String): Map<String, DomportValue> {
    val fields = (this as? DomportValue.Record)?.fields ?: invalid()
    if (!names.toSet().containsAll(fields.keys)) invalid()
    return fields
}
private fun <T> DomportValue.nullable(decode: (DomportValue) -> T): T? =
    if (this == DomportValue.Null) null else decode(this)

private fun <T> NativeResult<T>.encoded(encode: (T) -> DomportValue): NativeResult<DomportValue> = when (this) {
    is NativeResult.Ok -> try {
        NativeResult.Ok(encode(value))
    } catch (_: InvalidValue) {
        NativeResult.Failed("domport.invalid_result")
    }
    is NativeResult.Failed -> this
    is NativeResult.Unavailable -> this
    is NativeResult.Denied -> this
    NativeResult.Cancelled -> NativeResult.Cancelled
}
