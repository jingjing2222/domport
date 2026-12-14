package dev.domport.example

import android.content.ClipData
import android.provider.Settings
import android.text.Editable
import android.text.TextWatcher
import android.view.ContentInfo
import android.view.View
import android.view.WindowInsets
import android.view.accessibility.AccessibilityNodeInfo
import android.view.inputmethod.BaseInputConnection
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputConnection
import android.view.inputmethod.InputMethodManager
import android.widget.Button
import android.widget.EditText
import dev.domport.AccessibilityObservation
import dev.domport.EditorObservation
import java.io.File
import org.json.JSONArray
import org.json.JSONObject

internal class Editing(val app: Interaction) {
    private val host get() = app.host
    private val reference get() = app.baseline
    private val allowed = listOf("", "ㄱ", "가", "각", "가가", "가ㄱ", "한가", "한가a", "한가ab")
    private var active: EditText? = null
    private var other: EditText? = null
    private var locked = false
    private var reporting = false
    private var exerciseConnection: InputConnection? = null
    private var sent = 0L
    private var applied = 0L
    private var planRevision = 0L
    private var planSequence = 0L

    fun semantics(event: AccessibilityObservation) {
        if (event.phase == "installed") {
            planRevision = host.revision
            planSequence = event.sequence
            app.record("editor-plan", data("revision" to planRevision, "sequence" to planSequence))
        } else if (event.phase == "action") {
            app.record("editor-action", data("revision" to host.revision, "sequence" to event.sequence,
                "view" to event.view, "action" to event.action))
        }
    }
    private fun planReady(field: EditText): Boolean {
        val client = host.getChildAt(0) as? android.widget.ScrollView ?: return false
        return host.generation == app.expectedGeneration && planRevision > 0 && host.revision == planRevision &&
            host.hasWindowFocus() && !host.isLayoutRequested && client.width == host.width &&
            client.height == host.height && field.isAttachedToWindow && field.isShown && field.isEnabled
    }

    private fun state(field: EditText): JSONObject = data(
        "value" to allowed.indexOf(field.text.toString()),
        "selection" to JSONArray(listOf(field.selectionStart, field.selectionEnd)),
        "marked" to JSONArray(listOf(BaseInputConnection.getComposingSpanStart(field.text),
            BaseInputConnection.getComposingSpanEnd(field.text))))
    private fun watch(field: EditText, key: String) {
        field.addTextChangedListener(object : TextWatcher {
            override fun beforeTextChanged(s: CharSequence?, start: Int, count: Int, after: Int) {}
            override fun onTextChanged(s: CharSequence?, start: Int, before: Int, count: Int) {}
            override fun afterTextChanged(value: Editable?) {
                if (!locked && field.isFocused && (field === active || field === reference)) {
                    val phase = app.phase
                    field.post { if (phase == app.phase && !locked && field.isFocused) {
                        app.record("keyboard", state(field).put("target", key))
                    } }
                }
            }
        })
    }
    fun setup() {
        locked = false
        active = null
        other = null
        exerciseConnection = null
        sent = 0
        applied = 0
        planRevision = 0
        planSequence = 0
        reporting = false
        if (app.phase == "plain") watch(reference, "baseline")
        app.status.text = "Preparing the document"
    }
    fun observe(event: EditorObservation) {
        if (event.phase == "submitted") sent = event.sequence
        if (event.phase == "applied") {
            applied = maxOf(applied, event.sequence)
            if (reporting) host.post { if (reporting) mounted() }
        }
        app.record("edit", data("operation" to event.phase, "view" to event.viewId,
            "sequence" to event.sequence, "command" to event.command, "intent" to event.intent))
    }
    fun mounted() {
        if (active == null) {
            val fields = (2L..18L).mapNotNull { host.nativeView(it) as? EditText }
            if (fields.size != 2) return
            active = fields[0]
            other = fields[1]
            watch(fields[0], "document")
            host.post { prompt(if (app.phase == "plain") reference else fields[0]) }
        }
        if (reporting && other?.isFocused == true) {
            val output = (2L..18L).mapNotNull { host.nativeView(it) as? Button }
                .map { it.text.toString() }.firstOrNull { it.startsWith("{") } ?: return
            reporting = false
            app.record("script", data("result" to JSONObject(output), "same" to
                (2L..18L).any { host.nativeView(it) === active }, "other" to other?.isFocused))
            host.post {
                if (app.phase == "plain") app.load("react")
                else if (app.practice && app.automatic == null) app.stop(if (app.keyboard) "keyboard" else "rehearsal")
                else app.load("scroll")
            }
        }
    }
    private fun prompt(field: EditText) {
        if (app.closed) return
        val target = if (field === reference) "native reference" else app.phase + " blue field"
        locked = false
        if (!app.practice) {
            app.status.text = "Tap " + target + ". Type ㄱ ㅏ ㄱ ㅏ on the Korean keyboard, then tap Check."
            app.button("Check 가가") {
                if (field.isFocused && field.text.toString() == "가가") begin(field)
            }
        } else {
            app.status.text = "Testing composition in the " + target
            // onApplied can precede installation of the new document's
            // accessibility plan. Sample a stable mount before a single click.
            var lastPlan = 0L
            fun request(remaining: Int) {
                if (app.closed || locked) return
                if (field === reference && field.requestFocus()) return awaitFocus(field, System.nanoTime())
                if (field !== reference) {
                    val current = if (planReady(field)) planSequence else 0L
                    if (current > 0 && current == lastPlan) {
                        if (!activate(0)) return app.stop("focus-action")
                        return awaitFocus(field, System.nanoTime())
                    }
                    lastPlan = current
                }
                if (remaining > 0) host.postDelayed({ request(remaining - 1) }, 25)
                else app.stop("focus")
            }
            request(100)
        }
    }
    @Suppress("DEPRECATION")
    private fun activate(index: Int): Boolean {
        val provider = host.accessibilityNodeProvider ?: return false
        val editors = host.accessibilityTraversal().filter { id ->
            val node = provider.createAccessibilityNodeInfo(id) ?: return@filter false
            try { node.className == "android.widget.EditText" } finally { node.recycle() }
        }
        return editors.size == 2 && provider.performAction(editors[index], AccessibilityNodeInfo.ACTION_CLICK, null)
    }
    // ACTION_CLICK acknowledges dispatch. Focus is published by a later
    // document turn, which can be slower than a fixed startup delay. Never
    // repeat the action or the first composing edit while waiting for it.
    private fun awaitFocus(field: EditText, start: Long) {
        if (app.closed || locked) return
        val elapsed = (System.nanoTime() - start) / 1_000_000
        val focused = field.isFocused && field.hasWindowFocus() && field.isAttachedToWindow && field.isEnabled
        // A pending switch between served editors can clear the composing
        // range. Wait for the system connection to this particular field.
        val imm = checkNotNull(app.activity.getSystemService(InputMethodManager::class.java))
        val served = focused && imm.isActive(field) && imm.isAcceptingText
        if (!served) {
            if (elapsed >= 10000) {
                app.record("focus-wait", data("focused" to field.isFocused, "window" to field.hasWindowFocus(),
                    "attached" to field.isAttachedToWindow, "active" to imm.isActive(field),
                    "accepting" to imm.isAcceptingText, "revision" to host.revision,
                    "plan" to planRevision, "sequence" to planSequence, "elapsed" to elapsed))
                return app.stop("focus-timeout")
            }
            host.postDelayed({ awaitFocus(field, start) }, 20)
            return
        }
        app.record("editor-ready", state(field)
            .put("target", if (field === reference) "baseline" else "document")
            .put("focused", focused).put("served", served).put("waitMs", elapsed))
        if (app.keyboard) return awaitKeys(field, 0)
        exerciseConnection = field.onCreateInputConnection(EditorInfo()) ?: return app.stop("connection")
        exercise(field, 0)
    }
    // Only the external driver taps the four Korean keys. A ready receipt is
    // published after the editor, Gboard and the requested subtype agree.
    @Suppress("DEPRECATION")
    private fun awaitKeys(field: EditText, next: Int) {
        if (app.closed || locked) return
        val imm = checkNotNull(app.activity.getSystemService(InputMethodManager::class.java))
        val focused = field.isFocused && field.hasWindowFocus() && imm.isActive(field)
        val visible = field.rootWindowInsets?.isVisible(WindowInsets.Type.ime()) == true
        if (!visible && field.hasWindowFocus() && field.isFocused) imm.showSoftInput(field, 0)
        val value = state(field)
        if (!focused || !visible || value.getInt("value") != next) {
            host.postDelayed({ awaitKeys(field, next) }, 100)
            return
        }
        val subtype = imm.currentInputMethodSubtype ?: return app.stop("subtype")
        val ime = Settings.Secure.getString(app.activity.contentResolver, Settings.Secure.DEFAULT_INPUT_METHOD)
        val detail = value.put("target", if (field === reference) "baseline" else "document")
            .put("ime", ime).put("subtype", subtype.hashCode()).put("language", subtype.languageTag)
            .put("shown", visible).put("active", focused)
        app.record("ime-step", detail)
        val receipt = data("nonce" to app.input.getString("nonce"), "phase" to app.phase, "data" to detail)
        val file = File(app.activity.filesDir, "keyboard.tmp")
        file.writeText(receipt.toString())
        check(file.renameTo(File(app.activity.filesDir, "keyboard.json")))
        if (next == 4) host.postDelayed({ begin(field) }, 250)
        else host.postDelayed({ awaitKeys(field, next + 1) }, 100)
    }
    private fun exercise(field: EditText, n: Int) {
        check(!app.keyboard)
        if (app.closed) return
        if (n == 4) { begin(field); return }
        if (exerciseConnection?.setComposingText(
                listOf("ㄱ", "가", "각", "가가")[n], 1) != true) return app.stop("practice")
        host.postDelayed({ exercise(field, n + 1) }, 160)
    }
    private fun begin(field: EditText) {
        if (locked || app.closed) return
        locked = true
        app.action.visibility = View.GONE
        app.status.text = "Checking the selection, paste and rapid edits"
        if (!app.practice || app.keyboard) exerciseConnection = field.onCreateInputConnection(EditorInfo())
        change(field, 0)
    }
    private fun change(field: EditText, step: Int, retries: Int = 100) {
        if (app.closed) return
        if (field !== reference && (sent != applied || step == 6 && !planReady(field)) && retries > 0) {
            host.postDelayed({ change(field, step, retries - 1) }, 25)
            return
        }
        if (!field.isFocused || retries == 0) return app.stop("editor")
        app.record("mutation", state(field).put("target", if (field === reference) "baseline" else "document")
            .put("step", step))
        val connection = exerciseConnection ?: return app.stop("connection")
        val ok = when (step) {
            0 -> connection.finishComposingText()
            1 -> connection.setSelection(1, 1)
            2 -> connection.deleteSurroundingText(1, 0)
            3 -> {
                val data = ClipData.newPlainText("Fixed fixture", "한")
                field.performReceiveContent(ContentInfo.Builder(data, ContentInfo.SOURCE_CLIPBOARD).build()) == null
            }
            4 -> connection.setSelection(2, 2)
            5 -> connection.commitText("a", 1) && connection.commitText("b", 1)
            else -> {
                exerciseConnection = null
                if (field.text.toString() != "한가ab") return app.stop("lost-input")
                if (field === reference) {
                    reference.clearFocus()
                    reference.visibility = View.GONE
                    prompt(checkNotNull(active))
                } else {
                    reporting = true
                    val accepted = activate(1)
                    app.record("editor-handoff", data("accepted" to accepted, "revision" to host.revision,
                        "sequence" to planSequence, "edit" to sent))
                    if (!accepted) app.stop("textarea")
                }
                return
            }
        }
        if (!ok) return app.stop("edit-command")
        host.postDelayed({ change(field, step + 1) }, 135)
    }
}
