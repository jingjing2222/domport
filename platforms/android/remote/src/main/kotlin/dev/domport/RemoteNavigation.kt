package dev.domport

import android.os.Handler
import android.os.Looper
import org.json.JSONObject

data class DomportNavigation(
    val request: Long, val generation: Long, val kind: Kind,
    val httpStatus: Int, val url: String,
    internal val park: Long = 0, internal val restore: Long = 0,
) {
    enum class Kind(val wire: Int) {
        START(1), COMMIT(2), FRAGMENT(3), COMPLETE(4), NO_CONTENT(5),
        DOWNLOAD(6), FAILED(7), CANCELLED(8), DOWNLOADING(9)
    }
}

internal object RemoteNative {
    @JvmStatic external fun command(handle: Long, op: Int, payload: ByteArray?): Int
    @JvmStatic external fun step(handle: Long, now: Long, fields: LongArray): ByteArray?
}

/** Construct and drive from the surface's document Looper only. */
internal class RemoteNavigation(
    private val handle: Long,
    private val stopped: () -> Boolean,
    private val receive: (DomportNavigation) -> Unit,
    private val failure: (Int) -> Unit,
    private val flush: () -> Unit,
) {
    private val worker = Handler(checkNotNull(Looper.myLooper()))
    private val continuation = Runnable { step() }
    private var activeRequest: Long? = null
    private var configured: Boolean? = null
    private var fromApp = false

    fun configure(directory: String, account: String, testRootPEM: ByteArray?, scripting: Boolean) {
        val payload = JSONObject().apply {
            put("directory", directory)
            put("account", account)
            put("testRootPEM", testRootPEM?.decodeToString(throwOnInvalidSequence = true) ?: JSONObject.NULL)
            put("scripting", scripting)
        }.toString().encodeToByteArray()
        val status = RemoteNative.command(handle, 0, payload)
        configured = status == 0
        if (status != 0) failure(status)
    }

    fun navigate(request: HostRequest, defaultDirectory: () -> String) {
        // Admission can fail. Keep the active app cancellable without
        // granting any explicit URL the app's private profile.
        val needsProfile = request is HostRequest.Navigate || !fromApp
        if (configured == null && needsProfile) configure(defaultDirectory(), "default", null, true)
        if (configured != true && needsProfile) return
        val op = when (request) {
            is HostRequest.Navigate -> 1
            HostRequest.Back -> 2
            HostRequest.Forward -> 3
            HostRequest.Retry -> 4
            HostRequest.Cancel -> 5
            else -> error("Invalid navigation command")
        }
        val bytes = (request as? HostRequest.Navigate)?.url?.toASCIIString()?.encodeToByteArray()
        val status = RemoteNative.command(handle, op, bytes)
        if (status == 0) {
            if (request is HostRequest.Navigate) fromApp = false
            step()
        } else failure(status)
    }

    fun startedApp() {
        fromApp = true
        step()
    }

    fun pollAfterInput(): Boolean {
        if (configured != true && !fromApp) return false
        step()
        return true
    }

    fun replaced() {
        fromApp = false
        worker.removeCallbacks(continuation)
        activeRequest = null
    }

    private fun step() {
        worker.removeCallbacks(continuation)
        if (stopped()) return
        val fields = LongArray(9)
        var steps = 0
        do {
            fields[0] = -9
            val bytes = RemoteNative.step(handle, System.nanoTime(), fields)
            if (fields[0] != 0L) { failure(fields[0].toInt()); return }
            if (fields[3] != 0L) {
                val kind = DomportNavigation.Kind.entries.firstOrNull { it.wire == fields[3].toInt() }
                    ?: run { failure(-9); return }
                val beginning = kind == DomportNavigation.Kind.START || kind == DomportNavigation.Kind.DOWNLOADING
                if (beginning) activeRequest = fields[1]
                // Same-document navigations have their own IDs. They neither
                // replace nor complete the transport that committed this document.
                val local = kind == DomportNavigation.Kind.FRAGMENT
                if (local || activeRequest == null || activeRequest == fields[1]) {
                    receive(DomportNavigation(fields[1], fields[2], kind, fields[4].toInt(),
                        bytes?.decodeToString(throwOnInvalidSequence = true).orEmpty(), fields[7], fields[8]))
                    if (!local && !beginning && kind != DomportNavigation.Kind.COMMIT) {
                        activeRequest = null
                    }
                }
            }
            steps += 1
        } while (fields[6] != 0L && steps < 16 && !stopped())
        if (stopped()) return
        flush()
        if (fields[6] != 0L) worker.post(continuation)
        else if (fields[5] != 0L) worker.postDelayed(continuation, 16)
    }
}
