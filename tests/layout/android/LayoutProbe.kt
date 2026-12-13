package dev.domport.example

import android.app.Activity
import android.content.pm.ActivityInfo
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.RectF
import android.graphics.drawable.BitmapDrawable
import android.view.View
import android.view.ViewGroup
import android.widget.ImageView
import android.widget.ScrollView
import android.widget.TextView
import dev.domport.*
import java.io.File
import java.net.URI
import kotlin.math.abs
import org.json.JSONArray
import org.json.JSONObject

fun createSession(activity: Activity, host: DomportView, status: TextView): PlaygroundSession =
    LayoutProbe(activity, host, status)

private class LayoutProbe(val activity: Activity, val host: DomportView, val status: TextView) :
    PlaygroundSession {
    override val title = "Native layout"
    private val runtime = NativeRuntime(observe = ::observe)
    private val records = JSONArray()
    private val density = host.resources.displayMetrics.density
    private var original: View? = null
    private var closed = false
    private var disposed = false
    private var taps = 0
    private var failure: String? = null
    private val source = activity.assets.open("layout.html").use { it.readBytes() }
    private fun save() {
        val result = JSONObject().put("sha", activity.getString(dev.domport.R.string.domport_build_sha))
            .put("error", failure ?: JSONObject.NULL)
            .put("sha256", java.security.MessageDigest.getInstance("SHA-256").digest(source)
                .joinToString("") { "%02x".format(it) })
            .put("closed", closed).put("taps", taps).put("frames", records)
        val file = File(activity.filesDir, "layout.json")
        val temp = File(activity.filesDir, "layout.tmp")
        temp.writeText(result.toString())
        check(temp.renameTo(file))
    }
    private fun fail(message: String) {
        failure = message
        status.text = message
        save()
        finish()
    }
    override fun start() {
        status.text = "Waiting for mount"
        host.onError = { fail(it.code) }
        host.onTap = { taps++ }
        host.attach(runtime)
        host.load(LocalDocument(URI("https://example.test/"), source))
    }
    private fun observe(event: RuntimeObservation) {
        if (event.type == "closed") {
            closed = event.values["status"] == 0 && host.childCount == 0
            save()
        } else if (event.type == "idle" && !disposed) {
            runCatching { inspect() }.onFailure { fail(it.stackTraceToString()) }
        }
    }
    private fun inspect() {
        val message = host.getChildAt(0) as? TextView
        if (message != null) { fail(message.text.toString()); return }
        // On a short landscape viewport the root overflows. ScrollView
        // owns one content plane, with the same mounted children inside.
        val viewport = host.getChildAt(0) as? ScrollView
        val roots = if (viewport == null) host else {
            check(host.childCount == 1 && viewport.childCount == 1)
            viewport.getChildAt(0) as ViewGroup
        }
        check(roots.childCount == 3) { "expected flex, grid and clip stage, found ${roots.childCount}" }
        val flex = roots.getChildAt(0) as ViewGroup
        val grid = roots.getChildAt(1) as ViewGroup
        check(flex.childCount == 3 && grid.childCount == 2)
        val first = flex.getChildAt(0)
        val target = flex.getChildAt(1)
        val fill = flex.getChildAt(2)
        if (original == null) original = target
        check(original === target)
        val image = grid.getChildAt(0) as ImageView
        val bitmap = (image.drawable as BitmapDrawable).bitmap
        val block = grid.getChildAt(1) as ViewGroup
        val line = block.getChildAt(0) as TextView
        val landscape = host.width > host.height
        val tapped = taps > 0
        val stage = roots.getChildAt(2) as ViewGroup
        check((stage.bottom > host.height) == (viewport != null)) { "root viewport does not match overflow" }
        val sample = Bitmap.createBitmap(stage.width, stage.height, Bitmap.Config.ARGB_8888)
        try {
            stage.draw(Canvas(sample))
            fun red(x: Int, y: Int) = sample.getPixel((x * density).toInt(), (y * density).toInt()) == Color.RED
            check(red(10, 10) && red(60, 10) == tapped && red(10, 60) != tapped && !red(60, 60)) {
                "mounted child did not clip on the requested axis"
            }
        } finally { sample.recycle() }
        val bounds = RectF(0f, 0f, target.width.toFloat(), target.height.toFloat())
        target.matrix.mapRect(bounds)
        bounds.offset(target.left.toFloat(), target.top.toFloat())
        val actual = listOf(flex.width - host.width, first.width, target.width, bounds.left,
            bounds.top, bounds.width(), bounds.height(), fill.right - flex.width, grid.top,
            block.left, image.width, image.height)
        val expected = listOf(0, if (landscape) 90 else 50, if (tapped) 80 else 60,
            if (landscape) 116 else 76, 8, if (tapped) 120 else 90, 45, 0, 80, 60,
            if (tapped) 12 else 24, if (tapped) 24 else 12)
        val css = actual.map { it.toFloat() / density }
        for (i in css.indices) check(abs(css[i] - expected[i]) < 1f) {
            "geometry index " + i + " on " + host.width + "x" + host.height + " " + css
        }
        check(bitmap.width == expected[10] && bitmap.height == expected[11])
        check(abs(line.height / density - 60) < 1f && line.text == "one two three four five six")
        val mode = if (landscape) "landscape" else "portrait"
        val pos = IntArray(2)
        flex.getLocationOnScreen(pos)
        val frame = JSONObject().put("orientation", mode).put("tapped", tapped)
            .put("generation", host.generation).put("revision", host.revision)
            .put("rootScroll", viewport != null).put("contentBottom", stage.bottom)
            .put("viewportHeight", host.height).put("width", host.width / density).put("height", host.height / density)
            .put("geometry", JSONArray(css)).put("lineHeight", line.height / density)
            .put("imageWidth", bitmap.width).put("imageHeight", bitmap.height)
            .put("tapX", pos[0] + bounds.left + 0.82f * bounds.width())
            .put("tapY", pos[1] + bounds.top + 0.85f * bounds.height())
        if (records.length() > 0) {
            val previous = records.getJSONObject(records.length() - 1)
            if (previous.getString("orientation") == mode && previous.getBoolean("tapped") == tapped) return
        }
        records.put(frame)
        status.text = mode + " " + bitmap.width + "x" + bitmap.height
        save()
        when (records.length()) {
            2 -> rotate(ActivityInfo.SCREEN_ORIENTATION_LANDSCAPE)
            3 -> rotate(ActivityInfo.SCREEN_ORIENTATION_PORTRAIT)
            4 -> finish()
        }
    }
    private fun rotate(orientation: Int) {
        host.postDelayed({ if (!disposed) activity.requestedOrientation = orientation }, 250)
    }
    override fun finish() {
        if (disposed) return
        disposed = true
        host.dispose()
    }
}
