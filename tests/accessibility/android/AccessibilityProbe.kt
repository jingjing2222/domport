@file:Suppress("DEPRECATION")
package dev.domport.example

import android.app.Activity
import android.graphics.Rect
import android.os.Build
import android.os.Bundle
import android.os.Looper
import android.view.accessibility.AccessibilityManager
import android.view.accessibility.AccessibilityNodeInfo as Info
import android.view.accessibility.AccessibilityNodeProvider
import android.widget.EditText
import android.widget.TextView
import dev.domport.AccessibilityObservation
import dev.domport.DomportView
import dev.domport.NativeRuntime
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.security.MessageDigest

fun createSession(activity: Activity, host: DomportView, status: TextView): PlaygroundSession =
    AccessibilityProbe(activity, host, status)

private class AccessibilityProbe(val activity: Activity, val host: DomportView, val status: TextView) : PlaygroundSession {
    override val title = "Accessible reader list"
    private val automated = activity.intent.getBooleanExtra("accessibilityTest", false)
    private val runtime = NativeRuntime()
    private val script = activity.assets.open("fixture.js").use { it.readBytes() }
    private val digest = MessageDigest.getInstance("SHA-256").digest(script).joinToString("") { "%02x".format(it) }
    private val manager = activity.getSystemService(AccessibilityManager::class.java)
    private val events = JSONArray()
    private val snapshots = JSONArray()
    private var phase = "Starting"
    private var failure = ""
    private var original = -1
    private var disabledRejected = false
    private var retiredRejected = false
    private var revision = 0L
    private var generation = 0L
    private val provider get() = checkNotNull(host.accessibilityNodeProvider)

    override fun start() {
        host.attach(runtime)
        host.onAccessibilityObservation = ::observe
        host.onError = { fail(it.code) }
        if (automated) status.setOnClickListener { next() }
        runtime.loadScriptForTesting(script)
    }

    private fun name(info: Info): String = info.contentDescription?.toString()?.takeIf { it.isNotEmpty() }
        ?: info.text?.toString().orEmpty()

    private fun named(label: String): Int = host.accessibilityTraversal().firstOrNull { id ->
        val info = provider.createAccessibilityNodeInfo(id) ?: return@firstOrNull false
        try { name(info) == label } finally { info.recycle() }
    } ?: -1

    private fun observe(event: AccessibilityObservation) {
        events.put(JSONObject().put("phase", event.phase).put("node", event.node)
            .put("sequence", event.sequence).put("view", event.view).put("action", event.action)
            .put("main", Looper.myLooper() == Looper.getMainLooper())
            .put("touchExploration", manager?.isTouchExplorationEnabled == true))
        if (event.phase != "installed") { save(); return }
        revision = host.revision
        generation = host.generation
        if (original < 0) original = named("Save reader")
        if (!automated) { record("TalkBack"); return }
        if (phase == "Starting") { record("Ready"); return }
        host.post { progress() }
    }

    private fun next() {
        when (phase) {
            "Ready" -> {
                val edit = named("Your name")
                val disabled = named("Unavailable")
                if (edit < 0 || disabled < 0) { fail("missing field or disabled button"); return }
                disabledRejected = !provider.performAction(disabled, Info.ACTION_CLICK, null)
                phase = "Focus"
                if (!provider.performAction(edit, Info.ACTION_ACCESSIBILITY_FOCUS, null) ||
                    !provider.performAction(edit, Info.ACTION_CLICK, null)) fail("activation refused")
            }
            "Flattened" -> {
                phase = "Updating"
                if (!provider.performAction(original, Info.ACTION_CLICK, null)) fail("lost action")
            }
            "Finished" -> {
                val retired = provider
                host.dispose()
                retiredRejected = !retired.performAction(original, Info.ACTION_CLICK, null)
                phase = "Retired"
                status.text = phase
                save()
            }
            else -> fail("unexpected transition")
        }
    }

    private fun progress() {
        when (phase) {
            "Focus" -> {
                val field = host.nativeView(4) as? EditText ?: return
                if (!field.isFocused) return
                phase = "Typing"
                val args = Bundle().apply { putCharSequence(Info.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, "Mina") }
                if (!provider.performAction(named("Your name"), Info.ACTION_SET_TEXT, args)) fail("set text")
            }
            "Typing" -> {
                if ((host.nativeView(4) as? EditText)?.text?.toString() != "Mina") return
                phase = "Saving"
                if (!provider.performAction(original, Info.ACTION_ACCESSIBILITY_FOCUS, null) ||
                    !provider.performAction(original, Info.ACTION_CLICK, null)) fail("save refused")
            }
            "Saving" -> if (named("Saved Mina") >= 0) record("Flattened")
            "Updating" -> {
                if (named("Updated 2 Mina") < 0) return
                phase = "Adjusting"
                if (!provider.performAction(named("Number of copies"), Info.ACTION_SCROLL_FORWARD, null)) fail("increment")
            }
            "Adjusting" -> {
                val slider = provider.createAccessibilityNodeInfo(named("Number of copies")) ?: return
                try { if (slider.text?.toString() == "5") record("Finished") } finally { slider.recycle() }
            }
        }
    }

    private fun record(stage: String) {
        phase = stage
        status.text = stage
        val rows = JSONArray()
        val root = provider.createAccessibilityNodeInfo(AccessibilityNodeProvider.HOST_VIEW_ID)
            ?: return fail("missing accessibility root")
        val traversal = host.accessibilityTraversal()
        if (root.childCount != traversal.size) { fail("traversal count"); return }
        root.recycle()
        for (id in traversal) {
            val info = provider.createAccessibilityNodeInfo(id) ?: return fail("missing node")
            val frame = Rect().also { info.getBoundsInScreen(it) }
            val state = if (Build.VERSION.SDK_INT >= 30) info.stateDescription?.toString() else null
            val hint = if (Build.VERSION.SDK_INT >= 26) info.hintText?.toString() else null
            val role = when {
                info.className == "android.widget.EditText" -> "editor"
                Build.VERSION.SDK_INT >= 28 && info.isHeading -> "heading"
                state == "Link" -> "link"
                info.className == "android.widget.Button" -> "button"
                info.className == "android.widget.CheckBox" -> "checkbox"
                info.className == "android.widget.SeekBar" -> "slider"
                else -> "text"
            }
            val value = if (role == "checkbox") {
                if (info.isChecked) "Checked" else "Unchecked"
            } else info.text?.toString().orEmpty()
            rows.put(JSONObject().put("name", name(info)).put("role", role).put("value", value)
                .put("hint", listOfNotNull(hint, state).joinToString(", ")).put("disabled", !info.isEnabled)
                .put("selected", info.isSelected).put("frame", JSONArray(listOf(frame.left, frame.top,
                    frame.width(), frame.height())))
                .put("textPath", !info.extras.getParcelableArray("dev.domport.text.bounds").isNullOrEmpty()))
            info.recycle()
        }
        val focus = provider.findFocus(Info.FOCUS_ACCESSIBILITY)
        val current = if (focus != null && name(focus) == "Save again") host.accessibilityFocusedNode ?: 0L else 0L
        focus?.recycle()
        snapshots.put(JSONObject().put("phase", phase).put("rows", rows).put("hasView", host.nativeView(5) != null)
            .put("same", original >= 0 && original == named(if (host.nativeView(5) == null) "Save again" else "Save reader"))
            .put("focused", current).put("revision", host.revision))
        save()
    }

    private fun fail(message: String) { failure = message; phase = "Failed"; status.text = phase; save() }
    private fun save() {
        val origin = IntArray(2).also { status.getLocationOnScreen(it) }
        val trace = JSONObject().put("sha", activity.getString(dev.domport.R.string.domport_build_sha))
            .put("generation", generation).put("revision", revision).put("phase", phase).put("error", failure)
            .put("digest", digest).put("automated", automated).put("events", events).put("snapshots", snapshots)
            .put("disabledRejected", disabledRejected).put("retiredRejected", retiredRejected)
            .put("screenReader", "TalkBack").put("buttonX", origin[0] + status.width / 2)
            .put("buttonY", origin[1] + status.height / 2)
        val file = File(activity.filesDir, "accessibility.tmp")
        file.writeText(trace.toString())
        check(file.renameTo(File(activity.filesDir, "accessibility.json")))
    }
    override fun finish() {}
}
