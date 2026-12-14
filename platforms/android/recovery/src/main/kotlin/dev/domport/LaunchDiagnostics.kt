package dev.domport

/** A private diagnostic receipt. Null retires an earlier ticket. */
class DomportLaunchMarker internal constructor(
    val appId: String,
    val surfaceId: Long,
    val generation: Long,
    val ticket: String?,
)

fun interface DomportLaunchObserver {
    /** Called synchronously on the document thread before candidate evaluation. */
    fun record(marker: DomportLaunchMarker)
}

internal class MarkerSink(private val observer: DomportLaunchObserver) {
    fun record(surface: Long, generation: Long, app: ByteArray, ticket: ByteArray): Boolean {
        observer.record(DomportLaunchMarker(
            app.decodeToString(), surface, generation,
            if (ticket.isEmpty()) null else ticket.decodeToString()
        ))
        return true
    }
}

internal object RecoveryNative {
    @JvmStatic external fun observe(handle: Long, sink: MarkerSink?): Int
    @JvmStatic external fun crash(handle: Long, app: ByteArray, ticket: ByteArray): Int
    @JvmStatic external fun history(handle: Long, app: ByteArray): ByteArray?
    @JvmStatic external fun background(handle: Long, generation: Long): Int
}
