package dev.domport

import android.view.View
import java.net.URI

data class NativeTap(val surfaceId: Long, val generation: Long, val revision: Long,
    val viewId: Long, val x: Float, val y: Float, val monotonicNs: Long)
data class HostViewport(val width: Float, val height: Float, val scale: Float,
    val insetLeft: Float, val insetTop: Float, val insetRight: Float, val insetBottom: Float)

sealed interface HostRequest {
    data class Open(val appId: String) : HostRequest
    data class Navigate(val url: URI) : HostRequest
    data class Load(val document: LocalDocument) : HostRequest
    data object Back : HostRequest
    data object Forward : HostRequest
    data object Retry : HostRequest
    data object Cancel : HostRequest
}
data class ExtensionRequest(val surfaceId: Long, val generation: Long, val requestId: Long,
    val capability: String, val major: Int, val methodId: Int, val payload: ByteArray)
sealed interface ExtensionResponse {
    data class Ok(val payload: ByteArray) : ExtensionResponse
    data object Unsupported : ExtensionResponse
    data object Incompatible : ExtensionResponse
    data object PolicyDenied : ExtensionResponse
    data object PermissionDenied : ExtensionResponse
    data object Cancelled : ExtensionResponse
    data class Failed(val code: String) : ExtensionResponse
}

interface DomportExtensions {
    fun submit(request: ExtensionRequest, completion: (ExtensionResponse) -> Unit)
    fun cancel(generation: Long, requestId: Long)
    fun close(generation: Long)
}

/** Called on the UI thread. Implementations queue VM work and post whole
 * transactions to the main looper. Return buffers independently from ACKs. */
interface DomportRuntime {
    fun attach(host: DomportView, extensions: DomportExtensions?)
    fun enqueue(request: HostRequest)
    fun resize(viewport: HostViewport)
    fun click(tap: NativeTap)
    fun dispose()
}

fun interface NativeViewProvider {
    fun create(kind: ViewKind, id: Long): View?
}
