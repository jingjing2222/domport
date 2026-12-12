package dev.domport

import java.net.URI

/** Entry bytes are owned by the document. The base URI resolves relative resources. */
class LocalDocument(val baseURL: URI, content: ByteArray) {
    private val bytes = content.copyOf()
    fun content(): ByteArray = bytes.copyOf()
}

data class HostEvent(val surfaceId: Long, val generation: Long, val revision: Long, val monotonicNs: Long)
data class HostFailure(val generation: Long, val code: String)

/** Call from the UI thread. A mount alone does not imply content was presented. */
interface DocumentHost {
    var onFirstMount: ((HostEvent) -> Unit)?
    var onFirstContentPresented: ((HostEvent) -> Unit)?
    var onError: ((HostFailure) -> Unit)?

    fun open(appId: String)
    fun loadURL(url: URI)
    fun load(document: LocalDocument)
    fun back()
    fun forward()
    fun retry()
    fun cancel()
    fun dispose()
}

/** Explicit failure for an unlinked host. Never emit synthetic lifecycle events. */
class UnsupportedHost : DocumentHost {
    override var onFirstMount: ((HostEvent) -> Unit)? = null
    override var onFirstContentPresented: ((HostEvent) -> Unit)? = null
    override var onError: ((HostFailure) -> Unit)? = null
    override fun open(appId: String): Nothing = unsupported()
    override fun loadURL(url: URI): Nothing = unsupported()
    override fun load(document: LocalDocument): Nothing = unsupported()

    override fun back(): Nothing = unsupported()
    override fun forward(): Nothing = unsupported()
    override fun retry(): Nothing = unsupported()
    override fun cancel(): Nothing = unsupported()

    private fun unsupported(): Nothing =
        throw UnsupportedOperationException("domport.host.unsupported")

    override fun dispose() {
        onFirstMount = null
        onFirstContentPresented = null
        onError = null
    }
}
