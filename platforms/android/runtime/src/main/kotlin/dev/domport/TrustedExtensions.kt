package dev.domport

/** Only the native application can construct this configuration. The bundled
 * manifest requests capabilities but never decides which ones are provided. */
enum class ExtensionOperation(val wire: Int, val capability: String) {
    SELECTION(1, "domport.haptics"),
    ANDROID_PROBE(3, "domport.android.probe")
}
enum class ExtensionAccess(val wire: Int) { POLICY_DENIED(0), ALLOWED(1), PERMISSION_DENIED(2) }
data class RegisteredExtension(
    val operation: ExtensionOperation, val access: ExtensionAccess,
    val major: Int = 1, val minor: Int = 0,
)
class TrustedExtensionHost(
    val app: String,
    val origin: String,
    val account: String,
    registrations: List<RegisteredExtension> = emptyList(),
    val allowTestProbes: Boolean = false,
) {
    internal val registrations = registrations.toList()
    init {
        require(this.registrations.distinctBy { it.operation }.size == this.registrations.size)
        require(this.registrations.all { it.major > 0 && it.minor >= 0 &&
            (allowTestProbes || it.operation != ExtensionOperation.ANDROID_PROBE) })
    }
    internal fun encode() = registrations.flatMap {
        listOf(it.operation.wire, it.major, it.minor, it.access.wire)
    }.toIntArray()
}

internal class ExtensionTicket(val fields: LongArray) {
    val generation = fields[1]
    val request = fields[2]
    val operation = ExtensionOperation.entries.single { it.wire.toLong() == fields[4] }
    // The opaque grant (fields[3]) is never passed to the application.
    fun external() = ExtensionRequest(fields[0], generation, request,
        operation.capability, 1, 1, byteArrayOf())
}

internal fun ExtensionResponse.encode(): Pair<Int,ByteArray> = when (this) {
    is ExtensionResponse.Ok -> 0 to payload.copyOf()
    ExtensionResponse.Unsupported -> 1 to byteArrayOf()
    ExtensionResponse.Incompatible -> 2 to byteArrayOf()
    ExtensionResponse.PolicyDenied -> 3 to byteArrayOf()
    ExtensionResponse.PermissionDenied -> 4 to byteArrayOf()
    ExtensionResponse.Cancelled -> 5 to byteArrayOf()
    is ExtensionResponse.Failed -> 6 to code.toByteArray()
}
