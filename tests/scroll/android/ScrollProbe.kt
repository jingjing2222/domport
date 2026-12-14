package dev.domport.example

import android.app.Activity
import android.os.Looper
import android.os.SystemClock
import android.view.MotionEvent
import android.view.Window
import android.view.Choreographer
import android.view.View
import android.view.ViewGroup
import android.widget.ScrollView
import android.widget.TextView
import dev.domport.DomportView
import dev.domport.NativeRuntime
import dev.domport.ScrollObservation
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.security.MessageDigest

fun createSession(activity: Activity, host: DomportView, status: TextView): PlaygroundSession =
    ScrollProbe(activity, host, status)

private class ScrollProbe(val activity: Activity, val host: DomportView, val status: TextView) :
    PlaygroundSession, Choreographer.FrameCallback {
    override val title = "Nested native scrolling"
    private val runtime = NativeRuntime()
    private val script = activity.assets.open("fixture.js").use { it.readBytes() }
    private val digest = MessageDigest.getInstance("SHA-256").digest(script).joinToString("") { "%02x".format(it) }
    private val trace = JSONArray()
    private val frames = JSONArray()
    private val taps = JSONArray()
    private val session = activity.intent.getStringExtra("terminalPan")
    private val terminal = session != null
    private val contacts = JSONArray()
    private var initial: View? = null
    private var panelStarted = false
    private var initialBorder: JSONArray? = null
    private var count = 0L
    private var last = -1
    private var output = ""
    private var failure = ""
    private var phase = "Starting"
    private var stopped = false
    private val density get() = activity.resources.displayMetrics.density
    private val main get() = Looper.myLooper() == Looper.getMainLooper()
    private fun origin(view: View) = IntArray(2).also { view.getLocationOnScreen(it) }

    // The normal launch observes only the final gesture. MotionEvent timestamps use
    // uptime, which lets us separate delivery lag from gaps in the swipe.
    private val windowCallback = requireNotNull(activity.window.callback)
    private var motion = JSONArray()
    private val observer = object : Window.Callback by windowCallback {
        override fun dispatchTouchEvent(event: MotionEvent): Boolean {
            if (terminal && phase == "Ready" && !stopped) {
                contacts.put(JSONObject().put("action", event.actionMasked).put("history", event.historySize)
                    .put("pointers", event.pointerCount).put("pointer", event.getPointerId(0))
                    .put("x", event.rawX).put("y", event.rawY)
                    .put("down", event.downTime).put("time", event.eventTime))
            }
            if (phase == "Script" && !stopped) {
                val received = SystemClock.uptimeMillis()
                if (event.actionMasked == MotionEvent.ACTION_DOWN) motion = JSONArray()
                val history = JSONArray()
                for (i in 0 until event.historySize) {
                    history.put(JSONArray(listOf(event.getHistoricalEventTime(i), event.getHistoricalY(i))))
                }
                motion.put(JSONObject().put("action", event.actionMasked).put("receivedMs", received)
                    .put("downMs", event.downTime).put("eventMs", event.eventTime)
                    .put("y", event.y).put("history", history))
            }
            return windowCallback.dispatchTouchEvent(event)
        }
    }

    override fun start() {
        activity.window.callback = observer
        status.text = phase
        host.attach(runtime)
        host.onError = { failure = it.code; setPhase("Failed") }
        host.onTap = { taps.put(it.viewId) }
        host.onScrollObservation = ::observe
        host.onApplied = {
            if (initial == null) {
                initial = host.nativeView(2)
                count = host.creationCount
            }
            val title = (host.nativeView(8) as? TextView)?.text?.toString().orEmpty()
            if (terminal && title.startsWith("terminal:")) {
                output = title.removePrefix("terminal:")
                setPhase("Terminal")
            } else if (title.startsWith("{")) {
                output = title
                setPhase("Finished")
            }
        }
        Choreographer.getInstance().postFrameCallback(this)
        runtime.loadScriptForTesting(script)
    }

    override fun doFrame(frameTimeNanos: Long) {
        if (stopped) return
        Choreographer.getInstance().postFrameCallback(this)
        val container = host.nativeView(2) as? ViewGroup ?: return
        val viewport = container.getChildAt(0) as? ScrollView ?: return
        val sticky = host.nativeView(3) ?: return
        if (initialBorder == null && phase == "Ready") {
            val panel = host.nativeView(75) as? ViewGroup
            val scroll = panel?.getChildAt(0) as? ScrollView
            if (scroll != null && scroll.scrollY > 0) initialBorder = borderGeometry()
        }
        if (viewport.scrollY == last) return
        last = viewport.scrollY
        val top = (origin(sticky)[1] - origin(host)[1]) / density
        frames.put(JSONObject().put("time", System.nanoTime().toString()).put("y", last / density)
            .put("sticky", top).put("viewCount", host.creationCount).put("same", container === initial)
            .put("main", main).put("frame", frameTimeNanos.toString()))
    }

    private fun observe(event: ScrollObservation) {
        trace.put(JSONObject().put("phase", event.phase).put("view", event.viewId).put("sequence", event.sequence)
            .put("time", event.monotonicNs.toString()).put("duration", event.durationNs.toString())
            .put("x", event.x).put("y", event.y).put("main", main))
        if (event.phase == "plan" && phase == "Starting") setPhase("Ready")
        if (event.viewId == 75L && event.phase == "drag") panelStarted = true
        if (event.viewId == 75L && panelStarted && event.phase == "processedEnd") setPhase("Panel")
        if (event.viewId == 5L && event.phase == "processedEnd" && phase == "Panel") setPhase("Nested")
        if (event.viewId == 5L && event.phase == "script") setPhase("Script")
        if (event.phase == "processedEnd" || event.phase == "plan") save()
    }

    private fun setPhase(value: String) {
        phase = value
        status.text = value
        save()
    }

    private fun nativeViewports(): JSONArray {
        val viewports = JSONArray()
        // Probe the full mounted node range, including hidden and
        // transformed viewports. Do not filter by expected scroll IDs.
        // ID 1 is the host and is not included in creationCount.
        for (id in 1L..(count + 1)) {
            val owner = host.nativeView(id) as? ViewGroup ?: continue
            val viewport = owner.getChildAt(0) as? ScrollView ?: continue
            if (viewport.isAttachedToWindow && viewport.childCount == 1 && viewport.parent === owner) {
                viewports.put(id)
            }
        }
        return viewports
    }

    private fun borderGeometry(): JSONArray {
        val panel = host.nativeView(75) as? ViewGroup ?: return JSONArray()
        val child = host.nativeView(76) ?: return JSONArray()
        val viewport = panel.getChildAt(0) as? ScrollView ?: return JSONArray()
        val (x, y) = origin(panel)
        val (left, top) = origin(viewport)
        val (childX, childY) = origin(child)
        val metrics = listOf(left - x, top - y, viewport.width, viewport.height,
            childX - x, childY - y, viewport.scrollX, viewport.scrollY)
        return JSONArray(metrics.map { it / density })
    }

    private fun save() {
        val (x, y) = origin(host)
        val data = JSONObject().put("sha", activity.getString(dev.domport.R.string.domport_build_sha))
            .put("digest", digest).put("phase", phase).put("events", trace).put("frames", frames).put("motion", motion)
            .put("taps", taps).put("creationCount", count).put("output", output).put("error", failure)
            .put("nativeViewports", nativeViewports())
            .put("revision", host.revision).put("generation", host.generation)
            .put("same", initial != null && host.nativeView(2) === initial)
            .put("borderGeometry", initialBorder ?: borderGeometry())
            .put("originX", x).put("originY", y).put("density", density)
        if (terminal) {
            data.put("contacts", contacts).put("session", session)
                .put("slop", android.view.ViewConfiguration.get(activity).scaledTouchSlop)
        }
        val file = File(activity.filesDir, "scroll.tmp")
        file.writeText(data.toString())
        check(file.renameTo(File(activity.filesDir, if (terminal) "terminal.json" else "scroll.json")))
    }

    override fun finish() {
        stopped = true
        if (activity.window.callback === observer) activity.window.callback = windowCallback
        Choreographer.getInstance().removeFrameCallback(this)
    }
}
