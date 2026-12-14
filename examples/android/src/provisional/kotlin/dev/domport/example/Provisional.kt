package dev.domport.example

import android.app.Activity
import android.graphics.drawable.ColorDrawable
import android.os.Build
import android.os.SystemClock
import android.view.MotionEvent
import java.nio.ByteOrder
import android.view.View
import android.widget.TextView
import dev.domport.DomportView
import dev.domport.NativeTap
import org.json.JSONObject
import java.io.File
import java.nio.ByteBuffer
import java.security.MessageDigest

fun createSession(activity: Activity, host: DomportView, status: TextView): PlaygroundSession =
    Replay(activity, host, status)

private class Replay(
    val activity: Activity, val host: DomportView, val status: TextView
) : PlaygroundSession {
    override val title = "Domport · Provisional host"
    private val buffers = (1..3).map { n -> activity.assets.open("mount-$n.bin").use { it.readBytes() } }
    private val trace = File(activity.filesDir, "mount.jsonl")
    private val hash = MessageDigest.getInstance("SHA-256").apply { buffers.forEach(::update) }
        .digest().joinToString("") { "%02x".format(it) }
    private var tap: NativeTap? = null
    private var taps = 0
    private lateinit var child: View
    private var sequence = 0

    override fun start() {
        trace.writeText("")
        if (activity.intent.getBooleanExtra("testStaleRoot", false)) {
            host.post { verifyRootReplacement() }
            return
        }
        host.commitGeneration(7, 1)
        host.onTap = { event ->
            tap = event
            taps++
            record("tap")
            if (host.revision == 1L && event.viewId == 2L) {
                host.applyBatch(ByteBuffer.wrap(buffers[1]))
                status.text = "Updated the same view"
            }
        }
        status.text = "Tap the blue view"
        host.applyBatch(ByteBuffer.wrap(buffers[0]))
        child = checkNotNull(host.nativeView(2))
        child.contentDescription = "Provisional blue view"
        child.addOnLayoutChangeListener { _, _, _, _, _, _, _, _, _ ->
            when (host.revision) {
                1L -> if (sequence == 0) record("create")
                2L -> if (sequence == 2) record("update")
            }
        }
    }

    /** A separate lifecycle regression. Never append synthetic touches to the
     * real tap trace. Each replacement gets a new generation in its DPM1 header. */
    private fun verifyRootReplacement() {
        val received = mutableListOf<NativeTap>()
        host.onTap = { received.add(it) }
        fun replace(generation: Long) {
            host.commitGeneration(7, generation)
            val first = ByteBuffer.wrap(buffers.first().copyOf()).order(ByteOrder.LITTLE_ENDIAN)
            first.putLong(16, generation)
            host.applyBatch(first)
        }
        fun dispatch(action: Int) {
            val now = SystemClock.uptimeMillis()
            val event = MotionEvent.obtain(now, now, action, host.width - 4f, host.height - 4f, 0)
            try { host.dispatchTouchEvent(event) } finally { event.recycle() }
        }
        replace(1)
        dispatch(MotionEvent.ACTION_DOWN)
        dispatch(MotionEvent.ACTION_UP) // Android posts its click to the UI queue.
        replace(2)
        dispatch(MotionEvent.ACTION_DOWN)
        replace(3)
        dispatch(MotionEvent.ACTION_UP) // No matching DOWN in generation 3.
        host.post {
            val stale = received.size
            dispatch(MotionEvent.ACTION_DOWN)
            dispatch(MotionEvent.ACTION_UP)
            host.post {
                val result = JSONObject().put("stale", stale).put("received", received.size)
                    .put("target", received.singleOrNull()?.viewId)
                    .put("generation", received.singleOrNull()?.generation)
                    .put("scroll", scrollGeometry(activity))
                reattachGeometry(activity) { sample ->
                    result.put("reattach", sample)
                    File(activity.filesDir, "root.json").writeText(result.toString())
                }
            }
        }
    }

    override fun finish() {
        if (host.revision == 2L) {
            host.applyBatch(ByteBuffer.wrap(buffers[2]))
            record("destroy")
        }
        status.text = "Document disposed"
    }

    private fun record(type: String) {
        val position = IntArray(2)
        child.getLocationOnScreen(position)
        val input = tap.takeIf { type == "tap" }
        val event = JSONObject()
            .put("type", type).put("sequence", ++sequence).put("monotonicNs", System.nanoTime().toString())
            .put("sha", activity.intent.getStringExtra("buildSha") ?: "local")
            .put("runner", activity.intent.getStringExtra("runner") ?: "local")
            .put("engine", "contract").put("adapter", "android-view").put("bundleSha256", hash)
            .put("surfaceId", (input?.surfaceId ?: host.surfaceId).toString()).put("generation", (input?.generation ?: host.generation).toString())
            .put("requestId", JSONObject.NULL).put("elementId", (input?.viewId ?: 2L).toString())
            .put("device", Build.MODEL).put("osBuild", Build.FINGERPRINT)
            .put("origin", "domport-fixture://contracts")
        val data = JSONObject()
            .put("provisional", true).put("revision", host.revision.toString())
            .put("density", child.resources.displayMetrics.density).put("widthPx", child.width)
            .put("heightPx", child.height).put("xPx", position[0]).put("yPx", position[1])
            .put("argb", (child.background as ColorDrawable).color)
            .put("identity", System.identityHashCode(child)).put("sameObject", host.nativeView(2) === child)
            .put("class", child.javaClass.name).put("attached", host.childCount)
            .put("created", host.creationCount).put("tapCount", taps)
        tap?.let {
            data.put("target", it.viewId).put("tapRevision", it.revision)
                .put("tapX", it.x).put("tapY", it.y).put("tapTimeNs", it.monotonicNs.toString())
        }
        trace.appendText(event.put("data", data).toString() + "\n")
    }
}
