package dev.domport.example

import android.view.Choreographer
import android.view.View
import android.view.ViewGroup
import android.widget.ScrollView
import android.widget.TextView
import dev.domport.ScrollObservation
import org.json.JSONArray
import org.json.JSONObject

internal class Scrolling(val app: Interaction) : Choreographer.FrameCallback {
    private val host get() = app.host
    private val density get() = host.resources.displayMetrics.density
    private var index = -1
    private var original: View? = null
    private var count = 0L
    private var running = false
    val taps = JSONArray()
    fun start() {
        running = true
        app.status.text = if (app.automatic != null) "Testing nested scroll and hit targets"
            else "Drag green once. Flick orange up, wait, tap orange twice, then tap blue. Finally flick the stripes up."
        Choreographer.getInstance().postFrameCallback(this)
    }
    fun mounted() {
        if (original == null) {
            original = host.nativeView(2)
            count = host.creationCount
        }
        val result = (host.nativeView(8) as? TextView)?.text?.toString().orEmpty()
        if (running && result.startsWith("{")) {
            finish()
            app.record("scrolled", data("stats" to JSONObject(result), "taps" to taps, "count" to count,
                "same" to (original === host.nativeView(2))))
            host.post { app.load("feedback") }
        }
    }
    override fun doFrame(frameTimeNanos: Long) {
        if (!running) return
        Choreographer.getInstance().postFrameCallback(this)
        val outer = host.nativeView(2) as? ViewGroup ?: return
        val viewport = outer.getChildAt(0) as? ScrollView ?: return
        val position = viewport.scrollY
        // Record the callbacks that do not move the viewport too. A gap
        // between visible positions alone cannot identify a UI thread stall.
        if (app.automatic != null) {
            app.record("choreographer", data("vsyncNs" to frameTimeNanos.toString(), "y" to position / density))
        }
        if (position == index) return
        index = position
        fun top(view: View): Int = IntArray(2).also { view.getLocationOnScreen(it) }[1]
        val sticky = host.nativeView(3) ?: return
        app.record("frame", data("y" to index / density, "sticky" to (top(sticky) - top(host)) / density,
            "count" to host.creationCount, "same" to (original === outer)))
    }
    fun observe(event: ScrollObservation) {
        if (!running) return
        app.record("scroll", data("operation" to event.phase, "view" to event.viewId,
            "sequence" to event.sequence, "time" to event.monotonicNs.toString(),
            "duration" to event.durationNs.toString(), "y" to event.y))
    }
    fun finish() {
        running = false
        Choreographer.getInstance().removeFrameCallback(this)
    }
}
