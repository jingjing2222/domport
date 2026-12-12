package dev.domport.example

import android.app.Activity
import android.graphics.drawable.ColorDrawable
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.Process
import android.view.View
import android.widget.Button
import android.widget.LinearLayout
import android.widget.TextView
import dev.domport.DomportView
import dev.domport.HostEvent
import dev.domport.NativeRuntime
import dev.domport.NativeTap
import dev.domport.RuntimeObservation
import org.json.JSONObject
import java.io.File
import java.security.MessageDigest
import java.util.concurrent.Executors

fun createSession(activity: Activity, host: DomportView, status: TextView): PlaygroundSession =
    RuntimeSample(activity, host, status)

/** The playground accepts only bundled assets. An intent can select the
 * geometry variant but cannot supply a script, a URL, or a host permission. */
private class RuntimeSample(
    private val activity: Activity, private val host: DomportView, private val status: TextView,
) : PlaygroundSession {
    override val title = "Domport · QuickJS"
    private val capture = activity.intent.getBooleanExtra("capture", false)
    private val variant = activity.intent.getBooleanExtra("variant", false)
    private val file = if (variant) "variant.js" else "render.js"
    private val runtime = NativeRuntime(observe = ::observed)
    private val main = Handler(Looper.getMainLooper())
    private val io = Executors.newSingleThreadExecutor()
    private val trace = File(activity.filesDir, "runtime.jsonl")
    private val sha = activity.getString(dev.domport.R.string.domport_build_sha)
    private val runner = activity.intent.getStringExtra("runner") ?: "local"
    private val device = activity.intent.getStringExtra("avdProfile") ?: Build.MODEL
    private lateinit var script: ByteArray
    private var hash = ""
    private var count = 0
    private var deliveries = 0
    private var batches = 0
    private var creations = 0L
    private var generation = 0L
    private var input: NativeTap? = null
    private var first: View? = null
    private var last: View? = null
    private var layoutRevision = 0L
    private var acknowledged = 0L
    private var idleFrame: String? = null
    private val throwObserver = capture && activity.intent.getBooleanExtra("throwObserver", false)
    private var finished = false
    private var failed = false

    override fun start() {
        status.text = "Loading local script"
        host.onError = onFailure@{
            if (throwObserver && it.code == "domport.observer.-9") {
                record("observer-failed-after-commit", mapOf("revision" to host.revision))
                return@onFailure
            }
            failed = true
            status.text = "Load error · " + it.code
            record("error", mapOf("code" to it.code))
        }
        host.onTap = { tap ->
            deliveries++
            input = tap
            record("render-tap", mapOf("source" to "native", "deliveries" to deliveries,
                "revision" to tap.revision, "x" to tap.x, "y" to tap.y, "target" to tap.viewId,
                "time" to tap.monotonicNs.toString()), tap.viewId)
        }
        host.onApplied = {
            applied(it)
            if (throwObserver && it.revision == 1L && it.generation == 1L)
                throw IllegalStateException("Injected observer failure")
        }
        host.attach(runtime)
        val controls = host.parent as LinearLayout
        val reload = Button(activity).apply {
            text = "Reload"
            isEnabled = false
            setOnClickListener {
                if (!finished && ::script.isInitialized) runtime.loadScriptForTesting(script)
            }
        }
        controls.addView(reload, controls.indexOfChild(host) + 1,
            LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT))
        io.execute {
            if (capture) trace.writeText("")
            val payload = activity.assets.open(file).use { it.readBytes() }
            val digest = MessageDigest.getInstance("SHA-256").digest(payload)
                .joinToString("") { "%02x".format(it) }
            main.post {
                if (!finished) {
                    script = payload
                    hash = digest
                    reload.isEnabled = true
                    runtime.loadScriptForTesting(payload)
                }
            }
        }
    }

    private fun observed(event: RuntimeObservation) {
        val g = event.generation
        when (event.type) {
            "loaded" -> {
                generation = g
                batches = 0
                creations = 0
                layoutRevision = 0
                acknowledged = 0
                idleFrame = null
                record(if (g == 1L) "execution-start" else "reload-start",
                    event.values + mapOf("uiThread" to Process.myTid(), "asset" to file))
                // Inject only an obsolete, previously captured native tap. It
                // follows the real queue into dp_click on the document thread.
                if (capture && g > 1) input?.let(runtime::click)
            }
            "width-read" -> {
                val key = when {
                    g > 1 -> "reload-read"
                    event.values["read"] == 1L -> "render-read"
                    else -> "input-read"
                }
                record(key, event.values + ("readAt" to event.monotonicNs.toString()), event.values["node"] as Long)
            }
            "ack" -> {
                acknowledged = event.values["revision"] as Long
                record("ack", event.values)
            }
            "idle" -> {
                if (event.values["revision"] != host.revision) return
                idleFrame = event.values["frameNs"] as String
                emitIdle()
            }
            "closed" -> {
                record("closed", event.values + mapOf("children" to host.childCount,
                    "detached" to (last?.parent == null)))
                // No queued callbacks may reach a retired surface.
                input?.let(runtime::click)
                main.post {
                    val ok = !failed && event.values["status"] == 0 && host.childCount == 0
                    record("execution-complete", mapOf("exit" to if (ok) 0 else 1))
                    io.shutdown()
                }
            }
            else -> record(event.type, event.values)
        }
    }

    private fun applied(event: HostEvent) {
        batches++
        idleFrame = null
        val child = checkNotNull(host.nativeView(2))
        child.contentDescription = "Domport native panel"
        val increment = host.creationCount - creations
        creations = host.creationCount
        val kind = when {
            event.generation > 1L -> "reload-first"
            event.revision == 1L -> "render-first"
            else -> "render-update"
        }
        if (first == null) first = child
        last = child
        status.text = if (event.revision == 1L) "Tap the panel" else "Updated the same native view"
        val atBatch = batches
        child.addOnLayoutChangeListener(object : View.OnLayoutChangeListener {
            override fun onLayoutChange(v: View, l: Int, t: Int, r: Int, b: Int,
                oldLeft: Int, oldTop: Int, oldRight: Int, oldBottom: Int) {
                child.removeOnLayoutChangeListener(this)
                if (finished || event.generation != host.generation || event.revision != host.revision) return
                layoutRevision = event.revision
                val density = v.resources.displayMetrics.density
                record(kind, mapOf("width" to Math.round(v.width / density), "height" to Math.round(v.height / density),
                    "widthPx" to v.width, "heightPx" to v.height, "density" to density,
                    "argb" to (v.background as ColorDrawable).color, "attached" to v.isAttachedToWindow,
                    "creations" to increment, "totalCreations" to creations, "batches" to atBatch,
                    "nativeObject" to System.identityHashCode(v).toString(), "sameObject" to (v === first),
                    "class" to v.javaClass.name, "revision" to event.revision, "children" to host.childCount), 2)
                emitIdle()
            }
        })
    }

    private fun emitIdle() {
        if (idleFrame != null && layoutRevision > 0 && layoutRevision == acknowledged) {
            val name = when {
                generation > 1L -> "reload-idle"
                layoutRevision == 1L -> "initial-idle"
                else -> "render-idle"
            }
            record(name, mapOf("batches" to 0, "revision" to layoutRevision, "frameNs" to checkNotNull(idleFrame)))
            idleFrame = null
        }
    }

    private fun record(type: String, data: Map<String,Any>, element: Long? = null) {
        if (!capture) return
        val line = JSONObject().put("sha", sha).put("runner", runner)
            .put("bundleSha256", hash).put("device", device).put("osBuild", Build.FINGERPRINT)
            .put("type", type).put("sequence", ++count).put("monotonicNs", System.nanoTime().toString())
            .put("surfaceId", runtime.id.toString()).put("generation", generation.toString())
            .put("elementId", element?.toString() ?: JSONObject.NULL).put("requestId", JSONObject.NULL)
            .put("engine", "domport").put("adapter", "android-view").put("origin", "domport-fixture://local")
            .put("data", JSONObject(data).put("model", Build.MODEL)).toString()
        io.execute { trace.appendText(line + "\n") }
    }

    override fun finish() {
        finished = true
        status.text = "Disposed"
        host.dispose()
    }
}
