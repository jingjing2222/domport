package dev.domport.example

import android.app.Activity
import android.os.Build
import android.os.Looper
import android.view.View
import android.view.ViewGroup
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.TextView
import dev.domport.*
import dev.domport.extensions.*
import dev.domport.generated.DomportExtensionRegistry
import java.io.File
import org.json.JSONArray
import org.json.JSONObject

fun createSession(activity: Activity, host: DomportView, status: TextView): PlaygroundSession =
    Interaction(activity, host, status)

internal fun data(vararg pairs: Pair<String, Any?>) = JSONObject().apply {
    pairs.forEach { (key, value) -> put(key, value ?: JSONObject.NULL) }
}

internal class Interaction(val activity: Activity, val host: DomportView, val status: TextView) : PlaygroundSession {
    override val title = "Domport interaction"
    val runtime = NativeRuntime(71)
    val input = JSONObject(activity.assets.open("interaction.json").bufferedReader().use { it.readText() })
    val automatic = if (input.getString("mode") in setOf("android-auto", "handset-auto")) Automatic(this) else null
    val keyboard = input.getString("mode") == "android-keyboard"
    val practice = input.getString("mode") == "rehearsal" || automatic != null || keyboard
    val scripts = input.getJSONObject("scripts")
    val rows = JSONArray()
    val baseline = EditText(activity).apply { setSingleLine(true); hint = "Native reference" }
    val action = Button(activity)
    val alternate = Button(activity)
    val editors = Editing(this)
    val scrolling = Scrolling(this)
    val reader = Reader(this)
    var phase = "plain"
    var expectedGeneration = 1L
    var closed = false
    private var feedback = 0
    private var answered = false

    override fun start() {
        check(input.getString("appId") == activity.packageName)
        check(input.getString("sha") == activity.getString(dev.domport.R.string.domport_build_sha))
        if (automatic != null || keyboard) {
            host.keepScreenOn = true
            host.postDelayed({ stop("automation-timeout") }, if (keyboard) 300000L else 60000L)
        }
        val parent = host.parent as LinearLayout
        val bar = LinearLayout(activity)
        for (item in listOf(action, alternate)) {
            bar.addView(item, LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f))
        }
        parent.addView(bar, 2)
        parent.addView(baseline, 3)
        alternate.visibility = View.GONE
        val menu = DomportExtensionRegistry(allowTestProbes = false)
        menu.registerHaptics(AndroidHaptics(host, observe = { attempt ->
            record("haptic", data("api" to "View.performHapticFeedback", "invoked" to attempt.invoked,
                "returned" to attempt.returned, "outcome" to attempt.outcome,
                "observedNs" to attempt.monotonicNs.toString()))
            feedback++
        }))
        host.attach(runtime, AndroidExtensions(71, { host.generation }, menu) { null })
        host.onError = { stop("sdk") }
        host.onTap = { if (phase == "scroll") scrolling.taps.put(it.viewId) }
        host.onScrollObservation = {
            if (phase == "scroll" && host.generation == expectedGeneration) {
                scrolling.observe(it)
                automatic?.onScroll(it)
            }
        }
        host.onEditorObservation = {
            if (host.generation == expectedGeneration && phase in listOf("plain", "react")) editors.observe(it)
            else if (automatic != null && phase == "reader") {
                record("access-edit", data("operation" to it.phase, "view" to it.viewId, "sequence" to it.sequence))
            }
        }
        host.onAccessibilityObservation = {
            // Changing phase schedules a new document. The previous document
            // can still publish its last semantics before that mount arrives.
            if (host.generation == expectedGeneration) {
                if (phase == "reader") reader.observe(it)
                else if (phase == "plain" || phase == "react") editors.semantics(it)
            }
        }
        host.onApplied = applied@{
            if (host.generation != expectedGeneration) return@applied
            if (rows.length() == 0) record("execution-start", data("mode" to input.getString("mode")))
            when (phase) {
                "plain", "react" -> editors.mounted()
                "scroll" -> scrolling.mounted()
                "feedback" -> if (feedback < 2) automatic?.onFeedback() else if (!answered) {
                    val text = (host.nativeView(2) as? Button)?.text.toString()
                    if (text.contains(" · ")) {
                        answered = true
                        record("haptic-result", data("statuses" to JSONArray(text.split(" · "))))
                        if (automatic != null) {
                            host.post { load("reader") }
                            return@applied
                        }
                        status.text = "Did you feel a vibration during the selection test?"
                        alternate.visibility = View.VISIBLE
                        alternate.text = "Did not feel"
                        alternate.setOnClickListener { answer(false) }
                        button("Felt vibration") { answer(true) }
                    }
                }
            }
        }
        load("plain")
    }

    fun button(label: String, next: () -> Unit) {
        action.visibility = View.VISIBLE
        action.text = label
        action.setOnClickListener { if (!closed) next() }
    }
    fun load(name: String) {
        if (closed) return
        expectedGeneration = host.generation + 1
        phase = name
        action.visibility = View.GONE
        alternate.visibility = View.GONE
        val bytes = scripts.getString(name).encodeToByteArray()
        when (name) {
            "plain", "react" -> editors.setup()
            "scroll" -> scrolling.start()
            "reader" -> if (!reader.start()) return stop("reader-unavailable")
            "feedback" -> {
                status.text = if (automatic != null) "Testing haptic API calls"
                    else "Tap Check extensions once, then report whether you felt a vibration."
                runtime.loadTrustedExtensionScript(bytes, scripts.getString("requirements").encodeToByteArray(),
                    TrustedExtensionHost("test.app", "https://example.test", "test-account",
                        listOf(RegisteredExtension(ExtensionOperation.SELECTION, ExtensionAccess.ALLOWED))))
                return
            }
        }
        runtime.loadScriptForTesting(bytes)
    }
    private fun answer(felt: Boolean) {
        if (closed || phase != "feedback" || !answered) return
        record("perceived", data("felt" to felt))
        load("reader")
    }
    fun record(name: String, detail: JSONObject) {
        if (closed || host.generation != expectedGeneration) return
        if (rows.length() == 0 && name != "execution-start") record("execution-start", data("mode" to input.getString("mode")))
        rows.put(data("name" to name, "ns" to System.nanoTime().toString(), "phase" to phase,
            "surface" to host.surfaceId.toString(), "generation" to host.generation.toString(),
            "main" to (Looper.getMainLooper() == Looper.myLooper()), "data" to detail))
        if (rows.length() > 20000) stop("event-limit")
    }
    fun stop(reason: String) {
        if (closed) return
        if (reason == "complete") record("execution-complete", data("exit" to 0))
        closed = true
        scrolling.finish()
        action.visibility = View.GONE
        alternate.visibility = View.GONE
        baseline.visibility = View.GONE
        status.text = if (reason in setOf("complete", "rehearsal", "automated", "keyboard")) "Recorded" else "Stopped " + reason
        val output = data("sha" to input.getString("sha"), "mode" to input.getString("mode"),
            "appId" to activity.packageName, "nonce" to input.getString("nonce"), "digest" to input.getString("digest"),
            "build" to Build.FINGERPRINT, "model" to Build.MODEL, "reason" to reason, "rows" to rows)
        // A single atomic artifact, with no clipboard contents or typed strings.
        val temp = File(activity.filesDir, "interaction.tmp")
        temp.writeText(output.toString())
        check(temp.renameTo(File(activity.filesDir, "interaction.json")))
    }
    override fun finish() = stop("cancelled")
}
