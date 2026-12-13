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
    private val session = java.util.UUID.randomUUID().toString()
    private val focusListener = ViewTreeObserver.OnWindowFocusChangeListener { if (!disposed) save() }
    private val density = host.resources.displayMetrics.density
    private val phases = listOf("Before EOF", "Interactive", "Ready", "Styled first", "Restored", "Returned")
    private val completed = mutableMapOf<Long, Long>()
    private val presented = mutableMapOf<Long, HostEvent>()
    private var queuedGeneration = 0L
    private var original: Button? = null
    private var originalText: TextView? = null
    private var originalGeneration = 0L
    private var planned = 0L
    private var readyViewports: List<android.widget.ScrollView> = emptyList()
    private var failure: String? = null
    private var pending: String? = null
    private var disposed = false

    private fun save() {
        val result = JSONObject().put("sha", activity.getString(dev.domport.R.string.domport_build_sha))
            .put("session", session).put("focused", host.hasWindowFocus())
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
        host.onScrollObservation = {
            if (it.phase == "plan") {
                planned = host.generation
                host.invalidate()
            }
        }
        host.onFirstContentPresented = { event ->
            if (host.generation != event.generation || presented.put(event.generation, event) != null) {
                fail("duplicate or stale frame")
            }
            host.invalidate()
        }
        runtime.onNavigation = { event ->
            if (event.kind == DomportNavigation.Kind.COMPLETE) {
                if (completed.put(event.generation, event.request) != null) fail("duplicate completion")
                host.invalidate()
            }
        }
        host.onTap = { tap ->
            if (records.length() == 5) {
                runCatching { holdMainQueue(tap.generation) }.onFailure { fail(it.stackTraceToString()) }
            }
        }
        host.attach(runtime)
        host.viewTreeObserver.addOnPreDrawListener(this)
        host.viewTreeObserver.addOnWindowFocusChangeListener(focusListener)
        val config = JSONObject(activity.assets.open("lifecycle.json").bufferedReader().use { it.readText() })
        val directory = File(activity.filesDir, "profile").apply { mkdirs() }
        runtime.configureRemote(directory.absolutePath, "reader", config.getString("ca").toByteArray(), true)
        host.loadURL(URI(config.getString("url")))
        save()
    }
    // Debug probe only. The tap has already reached the document queue.
    // Hold this traversal until both commits exist, without mutating the
    // runtime or depending on network speed for a fixed-duration sleep.
    private fun holdMainQueue(before: Long) {
        val active = NativeRuntime::class.java.getDeclaredField("active").run {
            isAccessible = true
            get(runtime) as java.util.concurrent.atomic.AtomicLong
        }
        val deadline = System.nanoTime() + 2_500_000_000L
        while (active.get() < before + 2 && System.nanoTime() < deadline) Thread.sleep(2)
        queuedGeneration = active.get()
        check(host.generation == before && queuedGeneration == before + 2) {
            "expected two document commits before main delivery"
        }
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
            val restored = label == "Restored" || label == "Returned"
            check(original === button && restored == (originalGeneration != host.generation) && abs(width - 208) < 1)
            if (restored && host.generation !in completed) return
            if (label == "Returned") check(queuedGeneration == host.generation)
            check(line == null || originalText === line)
            if (label == "Before EOF" && (line == null || images == 0)) return
            if ((label == "Ready" || restored) && (line == null || images != 2 ||
                    abs(emAdvance - 76) > .1 || abs(advance - 76) * density > 4 || abs(line.textSize - 19 * density) > .01)) {
                val observation = "$label images=$images advance=$advance size=${line?.textSize} density=$density tracking=${line?.letterSpacing}"
                if (pending != observation) { pending = observation; save() }
                return
            }
        }
        val frame = presented[host.generation] ?: return
        if (records.length() > 0 && records.getJSONObject(records.length()-1).getString("phase") == label) return
        check(phases[records.length()] == label)
        if (label in listOf("Ready", "Restored", "Returned") && planned != host.generation) return
        val viewports = generateSequence(button.parent) { it.parent }
            .takeWhile { it !== host }.filterIsInstance<android.widget.ScrollView>().toList()
        if (label == "Ready") readyViewports = viewports
        val pos = IntArray(2)
        button.getLocationOnScreen(pos)
        check(button.isShown)
        records.put(JSONObject().put("phase", label).put("generation", host.generation).put("revision", host.revision)
            .put("width",width).put("height",height).put("images", images).put("advance",advance).put("created",host.creationCount)
            .put("emAdvance", emAdvance).put("density", density)
            .put("viewports", viewports.size).put("sameViewports", viewports == readyViewports)
            .put("completeRequest", completed[host.generation] ?: 0L).put("queuedGeneration", queuedGeneration)
            .put("presentationRevision", frame.revision).put("presentationNs", frame.monotonicNs.toString())
            .put("tapX",pos[0]+button.width/2).put("tapY",pos[1]+button.height/2))
        pending = null
        status.text = "$label revision " + host.revision
        save()
    }
    override fun finish() {
        if (disposed) return
        disposed = true
        if (host.viewTreeObserver.isAlive) {
            host.viewTreeObserver.removeOnWindowFocusChangeListener(focusListener)
            host.viewTreeObserver.removeOnPreDrawListener(this)
        }
        host.dispose()
    }
}
