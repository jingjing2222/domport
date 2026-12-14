package dev.domport.example

import android.app.Activity
import android.os.Looper
import android.view.View
import android.view.ViewGroup
import android.widget.TextView
import dev.domport.*
import dev.domport.extensions.AndroidExtensions
import dev.domport.extensions.AndroidHaptics
import dev.domport.generated.DomportExtensionRegistry
import java.io.File
import java.net.URI
import java.security.SecureRandom
import kotlin.math.abs
import org.json.JSONArray
import org.json.JSONObject

fun createSession(activity: Activity, host: DomportView, status: TextView): PlaygroundSession =
    SourceSession(activity, host, status)

private class SourceSession(val activity: Activity, val host: DomportView, val control: TextView) : PlaygroundSession {
    override val title = "Registered application"
    private val input = JSONObject(activity.assets.open("entry.json").bufferedReader().use { it.readText() })
    private val runtime = NativeRuntime(observe = ::observe)
    private val output = File(activity.filesDir, "entry.json")
    private val log = JSONArray()
    private val scale = activity.resources.displayMetrics.density
    private var frame = 0L
    private var complete = 0L
    private var phase = "loading"
    private var before: View? = null
    private var width = 0
    private var page = 0

    private fun event(type: String, vararg fields: Pair<String, Any>) {
        check(Looper.myLooper() == Looper.getMainLooper())
        val row = JSONObject().put("type", type).put("generation", host.generation)
            .put("revision", host.revision).put("timeNs", System.nanoTime().toString())
        fields.forEach { (name, value) -> row.put(name, value) }
        log.put(row)
        val tmp = File(output.parentFile, "entry.tmp")
        tmp.writeText(log.toString())
        check(tmp.renameTo(output))
    }

    private fun card(parent: ViewGroup): View? {
        for (i in 0 until parent.childCount) {
            val child = parent.getChildAt(i)
            if (child.isShown && child.alpha > 0 && abs(child.width - width * scale) <= 1f &&
                abs(child.height - 48 * scale) <= 1f) return child
            if (child is ViewGroup) card(child)?.let { return it }
        }
        return null
    }

    private fun gate() {
        if (frame != complete || frame != host.generation || frame == 0L || width <= 0 ||
            (phase != "loading" && phase != "editing")) return
        val card = card(host) ?: return
        val changed = phase == "editing"
        val same = before === card
        if (!changed) before = card
        phase = (if (changed) "edited" else "shown") + page
        control.text = phase
        control.postOnAnimation {
            val pos = IntArray(2)
            val button = IntArray(2)
            card.getLocationOnScreen(pos)
            control.getLocationOnScreen(button)
            event("ready", "phase" to phase, "same" to same, "class" to card.javaClass.name,
                "x" to pos[0], "y" to pos[1], "w" to card.width, "h" to card.height, "scale" to scale,
                "nextX" to button[0] + control.width / 2, "nextY" to button[1] + control.height / 2)
        }
    }

    private fun enter() {
        page++
        phase = "loading"
        control.text = phase
        frame = 0
        complete = 0
        width = 0
        event("entry", "page" to page)
        when (page) {
            1 -> host.open("catalog")
            2, 3 -> host.open("reader")
            4 -> {
                runtime.configureRemote(File(activity.filesDir, "ordinary").absolutePath,
                    "test-profile", input.getString("ca").encodeToByteArray())
                host.loadURL(URI(input.getString("url")))
            }
            else -> error("Unexpected entry")
        }
    }

    private fun register() {
        val path = File(activity.filesDir, "bundled.dpk")
        activity.assets.open("bundled.dpk").use { stream -> path.outputStream().use { stream.copyTo(it) } }
        for (name in listOf("catalog", "reader")) {
            val key = ByteArray(32).also { SecureRandom().nextBytes(it) }
            val value = input.getJSONObject(name)
                .put("directory", File(activity.filesDir, name).absolutePath)
                .put("localKey", key.joinToString("") { "%02x".format(it.toInt() and 255) })
            key.fill(0)
            if (name == "catalog") value.put("bundledPath", path.absolutePath)
            val data = value.toString().encodeToByteArray()
            runtime.registerApp(data)
            check(runCatching { runtime.registerApp(data) }.exceptionOrNull() is IllegalArgumentException)
            event("duplicate", "app" to name)
            data.fill(0)
        }
        check(runCatching { host.open("missing") }.exceptionOrNull() is IllegalArgumentException)
        event("missing")
    }

    override fun start() {
        host.onError = { phase = "error"; event("error", "code" to it.code) }
        host.onFirstMount = { event("mount", "clock" to it.monotonicNs.toString()) }
        host.onFirstContentPresented = {
            event("frame", "clock" to it.monotonicNs.toString())
            frame = it.generation
            gate()
        }
        host.onTap = {
            event("tap", "id" to it.viewId, "same" to (before === host.nativeView(it.viewId)))
            phase = "editing"
            width = 0
        }
        runtime.onNavigation = ::navigation
        val registry = DomportExtensionRegistry()
        registry.registerHaptics(AndroidHaptics(host) { attempt ->
            event("native", "api" to "View.performHapticFeedback", "document" to host.generation,
                "main" to (Looper.myLooper() == Looper.getMainLooper()), "invoked" to attempt.invoked,
                "performed" to (attempt.returned == true), "outcome" to attempt.outcome)
        })
        host.attach(runtime, AndroidExtensions(runtime.id, { host.generation }, registry) { null })
        control.setOnClickListener {
            if (phase.startsWith("edited")) {
                if (page == 4) { finish(); host.dispose() } else enter()
            }
        }
        register()
        enter()
    }

    private fun navigation(value: DomportNavigation) {
        event("navigation", "kind" to value.kind.wire, "request" to value.request,
            "document" to value.generation, "url" to value.url, "http" to value.httpStatus)
        when (value.kind) {
            DomportNavigation.Kind.COMPLETE -> { complete = value.generation; gate() }
            DomportNavigation.Kind.DOWNLOADING -> {
                control.text = "Downloading"
                event("acquiring", "preserved" to (before?.isAttachedToWindow == true))
            }
            DomportNavigation.Kind.START, DomportNavigation.Kind.COMMIT -> Unit
            else -> event("error", "code" to value.kind.name)
        }
    }

    private fun observe(value: RuntimeObservation) {
        when (value.type) {
            "width-read" -> {
                width = (value.values.getValue("width") as Number).toInt()
                event("width", "id" to value.values.getValue("node"),
                    "read" to value.values.getValue("read"), "width" to width)
                gate()
            }
            "ack" -> gate()
            "closed" -> event("closed", "status" to value.values.getValue("status"))
        }
    }
    override fun finish() {
        event("dispose")
        control.setOnClickListener(null)
    }
}
