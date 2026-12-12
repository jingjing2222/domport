package dev.domport.example

import android.app.Activity
import android.graphics.drawable.BitmapDrawable
import android.view.View
import android.view.ViewGroup
import android.view.ViewTreeObserver
import android.widget.Button
import android.widget.ImageView
import android.widget.TextView
import dev.domport.*
import java.io.File
import java.net.URI
import kotlin.math.abs
import org.json.JSONArray
import org.json.JSONObject

fun createSession(activity: Activity, host: DomportView, status: TextView): PlaygroundSession =
    LifecycleProbe(activity, host, status)

private class LifecycleProbe(val activity: Activity, val host: DomportView, val status: TextView) :
    PlaygroundSession, ViewTreeObserver.OnPreDrawListener {
    override val title = "Document lifecycle"
    private val runtime = NativeRuntime()
    private val records = JSONArray()
    private val density = host.resources.displayMetrics.density
    private val phases = listOf("Before EOF", "Interactive", "Ready", "Styled first", "Restored")
    private var original: Button? = null
    private var originalText: TextView? = null
    private var originalGeneration = 0L
    private var failure: String? = null
    private var pending: String? = null
    private var disposed = false

    private fun save() {
        val result = JSONObject().put("sha", activity.getString(dev.domport.R.string.domport_build_sha))
            .put("error", failure ?: JSONObject.NULL).put("frames", records).put("pending", pending ?: JSONObject.NULL)
        val file = File(activity.filesDir, "lifecycle.json")
        val temp = File(activity.filesDir, "lifecycle.tmp")
        temp.writeText(result.toString())
        check(temp.renameTo(file))
    }
    private fun fail(message: String) {
        failure = message
        status.text = message
        save()
    }
    override fun start() {
        status.text = "Waiting for document"
        host.onError = { fail(it.code) }
        host.attach(runtime)
        host.viewTreeObserver.addOnPreDrawListener(this)
        val config = JSONObject(activity.assets.open("lifecycle.json").bufferedReader().use { it.readText() })
        val directory = File(activity.filesDir, "profile").apply { mkdirs() }
        runtime.configureRemote(directory.absolutePath, "reader", config.getString("ca").toByteArray(), true)
        host.loadURL(URI(config.getString("url")))
        save()
    }
    override fun onPreDraw(): Boolean {
        if (!disposed && failure == null) runCatching { inspect() }.onFailure { fail(it.stackTraceToString()) }
        return true
    }
    private fun inspect() {
        val nodes = mutableListOf<View>()
        fun visit(view: View) {
            nodes.add(view)
            if (view is ViewGroup) for (i in 0 until view.childCount) visit(view.getChildAt(i))
        }
        visit(host)
        val button = nodes.filterIsInstance<Button>().firstOrNull() ?: return
        val label = button.text.toString()
        if (label == "Waiting") return
        val line = nodes.filterIsInstance<TextView>().firstOrNull { it.text.toString() == "IIII" }
        val images = nodes.filterIsInstance<ImageView>().mapNotNull { (it.drawable as? BitmapDrawable)?.bitmap }
            .count { it.width == 24 && it.height == 12 }
        val width = button.width / density
        val height = button.height / density
        val advance = (line?.paint?.measureText("IIII") ?: 0f) / density
        // Independently verify the face's exact em advance at an integer
        // pixel size. The screen rasterizer can round each fractional glyph.
        val emAdvance = line?.let {
            android.graphics.Paint(it.paint).apply { textSize = 19f }.measureText("IIII")
        } ?: 0f
        check(label in phases) { "unexpected button $label" }
        if (label == "Styled first") {
            check(originalGeneration != host.generation && button !== original)
            check(abs(width - 123) < 1 && abs(height - 63) < 1) { "unstyled CSS frame $width x $height" }
        } else {
            if (original == null) {
                original = button
                originalGeneration = host.generation
            }
            if (originalText == null) originalText = line
            if (label == "Ready" && records.length() == 4 && originalGeneration != host.generation) return
            check(original === button && (label == "Restored") == (originalGeneration != host.generation) && abs(width - 208) < 1)
            check(line == null || originalText === line)
            if (label == "Before EOF" && (line == null || images == 0)) return
            if ((label == "Ready" || label == "Restored") && (line == null || images != 2 ||
                    abs(emAdvance - 76) > .1 || abs(advance - 76) * density > 4 || abs(line.textSize - 19 * density) > .01)) {
                val observation = "$label images=$images advance=$advance size=${line?.textSize} density=$density tracking=${line?.letterSpacing}"
                if (pending != observation) { pending = observation; save() }
                return
            }
        }
        if (records.length() > 0 && records.getJSONObject(records.length()-1).getString("phase") == label) return
        check(phases[records.length()] == label)
        val pos = IntArray(2)
        button.getLocationOnScreen(pos)
        check(button.isShown)
        records.put(JSONObject().put("phase", label).put("generation", host.generation).put("revision", host.revision)
            .put("width",width).put("height",height).put("images", images).put("advance",advance).put("created",host.creationCount)
            .put("emAdvance", emAdvance).put("density", density)
            .put("tapX",pos[0]+button.width/2).put("tapY",pos[1]+button.height/2))
        pending = null
        status.text = "$label revision " + host.revision
        save()
    }
    override fun finish() {
        if (disposed) return
        disposed = true
        if (host.viewTreeObserver.isAlive) host.viewTreeObserver.removeOnPreDrawListener(this)
        host.dispose()
    }
}
