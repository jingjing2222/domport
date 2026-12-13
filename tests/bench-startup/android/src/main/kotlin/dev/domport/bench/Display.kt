package dev.domport.bench

import android.app.Activity
import android.graphics.Bitmap
import android.graphics.Color
import android.graphics.Rect
import android.os.Handler
import android.os.Looper
import android.view.Choreographer
import android.view.PixelCopy
import android.view.View
import org.json.JSONArray
import org.json.JSONObject
import kotlin.math.abs
import kotlin.math.roundToInt

internal class Display(private val activity: Activity, private val root: View) : Choreographer.FrameCallback {
    private val density = root.resources.displayMetrics.density
    private val choreographer = Choreographer.getInstance()
    private val handler = Handler(Looper.getMainLooper())
    private val pixels = Bitmap.createBitmap((251 * density).roundToInt(), (57 * density).roundToInt(),
        Bitmap.Config.ARGB_8888)
    private var latestFrame = 0L
    private var waiting = false
    private var live = true
    private var bounds = 0L
    private var attempts = 0
    private var origin = 0L
    private var target = 0
    private var color = 0
    private var callback: ((Long, JSONObject) -> Unit)? = null
    private var sequence = 0
    private var measuring = false
    val intervals = JSONArray()
    val expectedPeriods = JSONArray()
    var jank = 0
        private set

    fun start(hz: Int) {
        // Keep the request local to this activity. Changing display size or
        // user-wide refresh settings would invalidate comparisons across hosts.
        val display = checkNotNull(root.display)
        val current = display.mode
        val match = display.supportedModes.firstOrNull { mode ->
            mode.physicalWidth == current.physicalWidth && mode.physicalHeight == current.physicalHeight &&
                abs(mode.refreshRate - hz) < 0.2f
        }
        activity.window.attributes = activity.window.attributes.apply {
            preferredDisplayModeId = match?.modeId ?: 0
            preferredRefreshRate = hz.toFloat()
        }
        if (android.os.Build.VERSION.SDK_INT >= 35) {
            // Use the same frame-rate policy for each peer. Touch boost can
            // change cadence for several seconds after the measured tap.
            activity.window.setFrameRatePowerSavingsBalanced(false)
            activity.window.setFrameRateBoostOnTouchEnabled(false)
            root.setRequestedFrameRate(hz.toFloat())
        }
        choreographer.postFrameCallback(this)
    }

    fun beginMeasurement() {
        check(!measuring)
        measuring = true
        latestFrame = 0L
    }

    fun endMeasurement() { measuring = false }

    fun observe(since: Long, width: Int, orange: Boolean, found: (Long, JSONObject) -> Unit) {
        check(callback == null)
        target = width
        color = Color.parseColor(if (orange) "#ffaa00" else "#0066ff")
        callback = found
        sequence++
        attempts = 0
        origin = since
        bounds = since
        sample()
    }

    override fun doFrame(frameTimeNanos: Long) {
        if (!live) return
        if (measuring && latestFrame > 0) {
            val interval = frameTimeNanos - latestFrame
            val intended = 1e9 / checkNotNull(root.display).refreshRate
            if (interval > intended * 1.5) jank += 1
            intervals.put(interval.toString())
            expectedPeriods.put(intended.roundToInt().toString())
        }
        latestFrame = frameTimeNanos
        sample()
        choreographer.postFrameCallback(this)
    }

    private fun rgb(x: Int, y: Int) = "#%06x".format(pixels.getPixel(x, y) and 0xffffff)

    private fun matches(x: Int, y: Int): Boolean {
        val v = pixels.getPixel(x, y)
        return abs(Color.red(v) - Color.red(color)) <= 3 &&
            abs(Color.green(v) - Color.green(color)) <= 3 &&
            abs(Color.blue(v) - Color.blue(color)) <= 3
    }

    private fun sample() {
        val done = callback ?: return
        if (waiting || !live || !root.isAttachedToWindow || root.width < pixels.width) return
        if (!activity.hasWindowFocus() || root.display?.displayId != 0) return
        val xy = IntArray(2)
        root.getLocationInWindow(xy)
        val rect = Rect(xy[0], xy[1], xy[0] + pixels.width, xy[1] + pixels.height)
        val started = now()
        val mark = sequence
        waiting = true
        PixelCopy.request(activity.window, rect, pixels, { result ->
            waiting = false
            if (!live || mark != sequence) return@request
            if (!activity.hasWindowFocus() || root.display?.displayId != 0) return@request
            val observed = now()
            attempts++
            if (result != PixelCopy.SUCCESS || !matches(2, 2)) {
                if (result == PixelCopy.SUCCESS) bounds = started
                return@request
            }
            val w = (0 until pixels.width).firstOrNull { !matches(it, 3) } ?: return@request
            val h = (0 until pixels.height).firstOrNull { !matches(3, it) } ?: return@request
            if (abs(w - density * target) > 1f || abs(h - density * 48) > 1f ||
                !matches(w-3, h-3) || !matches(w/2, h/2) ||
                w + 1 >= pixels.width || h + 1 >= pixels.height ||
                pixels.getPixel(w+1, 3) != Color.WHITE || pixels.getPixel(3, h+1) != Color.WHITE) return@request
            callback = null
            done(observed, record("earliestNs" to maxOf(origin,bounds).toString(),
                "latestNs" to observed.toString(), "sampleStartNs" to started.toString(),
                "samples" to attempts, "color" to rgb(w/2,h/2),
                "right" to rgb(w+1,3), "bottom" to rgb(3,h+1),
                "width" to w / density, "height" to h / density))
        }, handler)
    }

    fun stop() {
        live = false
        callback = null
        choreographer.removeFrameCallback(this)
    }
}
