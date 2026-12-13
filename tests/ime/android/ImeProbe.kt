package dev.domport.example

import android.app.Activity
import android.content.ClipData
import android.os.Looper
import android.text.Editable
import android.text.TextWatcher
import android.view.ContentInfo
import android.view.ViewGroup
import android.view.inputmethod.BaseInputConnection
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputConnection
import android.widget.EditText
import android.widget.TextView
import dev.domport.DomportView
import dev.domport.EditorObservation
import dev.domport.NativeRuntime
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.security.MessageDigest

fun createSession(activity: Activity, host: DomportView, status: TextView): PlaygroundSession =
    ImeProbe(activity, host, status)

/** Normal launch keeps the field under the real device keyboard. Only the
 * integration runner opts in to the deterministic InputConnection probe. */
private class ImeProbe(val activity: Activity, val host: DomportView, val status: TextView) : PlaygroundSession {
    override val title = "Native text editing"
    private val automated = activity.intent.getBooleanExtra("imeTest", false)
    private val runtime = NativeRuntime()
    private val script = activity.assets.open("fixture.js").use { it.readBytes() }
    private val digest = MessageDigest.getInstance("SHA-256").digest(script).joinToString("") { "%02x".format(it) }
    private val events = JSONArray()
    private val baseline = JSONArray()
    private val hosted = JSONArray()
    private val reference = EditText(activity).apply {
        setSingleLine(true)
        hint = "Native baseline"
    }
    private var first: EditText? = null
    private var second: EditText? = null
    private var phase = "Starting"
    private var output = ""
    private var failure = ""
    private var stopped = false
    private var baselineDone = false
    private var lastSent = 0L
    private var lastApplied = 0L

    override fun start() {
        host.attach(runtime)
        host.onEditorObservation = ::observe
        host.onError = { fail(it.code) }
        host.onApplied = {
            val result = (host.nativeView(4) as? TextView)?.text?.toString().orEmpty()
            if (result.startsWith("{")) {
                output = result
                setPhase("Finished")
            }
        }
        (host.parent as ViewGroup).addView(reference, 2, android.widget.LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))
        runtime.loadScriptForTesting(script)
        if (!automated) {
            reference.addTextChangedListener(object : TextWatcher {
                override fun beforeTextChanged(s: CharSequence?, start: Int, count: Int, after: Int) {}
                override fun onTextChanged(s: CharSequence?, start: Int, before: Int, count: Int) {}
                override fun afterTextChanged(value: Editable?) {
                    reference.post { baseline.put(manualState(reference)); save() }
                }
            })
            reference.setOnFocusChangeListener { _, _ -> baseline.put(manualState(reference)); save() }
            baselineDone = true
            ready()
            return
        }
        host.post {
            if (!reference.requestFocus()) fail("baseline focus")
            else host.postDelayed({ run(reference, 0) }, 200)
        }
    }

    private fun ready() {
        if (phase == "Starting" && baselineDone && first != null && second != null) {
            setPhase(if (automated) "Ready" else "Enter test text, then record")
        }
    }

    private fun observe(event: EditorObservation) {
        events.put(JSONObject().put("phase", event.phase).put("view", event.viewId)
            .put("sequence", event.sequence).put("command", event.command).put("intent", event.intent)
            .put("main", Looper.myLooper() == Looper.getMainLooper()))
        if (event.phase == "submitted") {
            lastSent = event.sequence
            if (!automated && event.viewId == 2L) first?.let { hosted.put(manualState(it)); save() }
        }
        if (event.phase == "applied") lastApplied = maxOf(lastApplied, event.sequence)
        if (first == null) first = host.nativeView(2) as? EditText
        if (second == null) second = host.nativeView(3) as? EditText
        ready()
        if (!automated) return
        if (phase == "Ready" && first?.isFocused == true) {
            setPhase("Editing")
            host.postDelayed({ run(first!!, 0) }, 250)
        }
        if (phase == "Next" && second?.isFocused == true) {
            setPhase("Multiline")
            host.postDelayed({
                val area = second!!
                if (area.text.toString() != "A나Z") { fail("emoji"); return@postDelayed }
                val connection = area.onCreateInputConnection(EditorInfo())
                if (connection == null || !connection.setSelection(2, 2) || !connection.commitText("\n", 1)) {
                    fail("multiline connection")
                } else host.postDelayed({ setPhase("Report") }, 150)
            }, 250)
        }
    }

    private fun manualState(field: EditText): JSONObject = JSONObject()
        .put("value", field.text.toString()).put("selection", JSONArray(listOf(field.selectionStart, field.selectionEnd)))
        .put("marked", JSONArray(listOf(BaseInputConnection.getComposingSpanStart(field.text),
            BaseInputConnection.getComposingSpanEnd(field.text))))
        .put("ns", System.nanoTime().toString())

    private val rollover = JSONObject()

    // A keyboard may deliver work from the previous connection after the
    // same EditText has already issued its replacement. Exercise both stale
    // and live paths in the same UI turn, before any JS echo can repair it.
    private fun rotateConnection(field: EditText, old: InputConnection): Boolean {
        fun snapshot(): JSONObject = manualState(field).apply {
            remove("ns")
            put("submitted", lastSent)
        }
        val before = snapshot()
        val opened = old.beginBatchEdit() && old.beginBatchEdit()
        val current = field.onCreateInputConnection(EditorInfo()) ?: return false
        val active = current.beginBatchEdit()
        val ended = old.endBatchEdit()
        val began = old.beginBatchEdit()
        val inserted = old.commitText("!", 1)
        val exposed = !old.getTextBeforeCursor(1, 0).isNullOrEmpty()
        old.closeConnection()
        old.closeConnection()
        val after = snapshot()
        val text = current.getTextBeforeCursor(1, 0)?.toString()
        current.endBatchEdit()
        rollover.put("before", before).put("after", after)
            .put("opened", opened).put("active", active).put("current", text)
            .put("retired", JSONArray(listOf(ended, began, inserted, exposed)))
        return opened && active && !ended && !began && !inserted && !exposed &&
            text == "닭" && before.toString() == after.toString()
    }

    private val operations = listOf("initial", "initial jamo", "vowel", "final", "resyllabify", "commit",
        "middle", "delete", "paste", "end", "rapid",
        "emoji prefix", "compound final", "split final", "compound commit", "replace vowel", "flag paste")

    private fun run(field: EditText, step: Int, retries: Int = 100) {
        if (stopped || failure.isNotEmpty()) return
        val plain = field === reference
        if (!field.isFocused) { fail("lost focus"); return }
        if (!plain && lastApplied != lastSent) {
            if (retries > 0) host.postDelayed({ run(field, step, retries - 1) }, 20)
            else fail("missing editor acknowledgment " + lastSent)
            return
        }
        val editable = field.text
        if (step < operations.size) {
            val state = JSONObject().put("step", operations[step]).put("value", editable.toString())
                .put("selection", JSONArray(listOf(field.selectionStart, field.selectionEnd)))
                .put("marked", JSONArray(listOf(BaseInputConnection.getComposingSpanStart(editable),
                    BaseInputConnection.getComposingSpanEnd(editable))))
            (if (plain) baseline else hosted).put(state)
            save()
        }
        val input = field.onCreateInputConnection(EditorInfo()) ?: return fail("connection unavailable")
        val ok = when (step) {
            in 0..3 -> input.setComposingText(listOf("ㄱ", "가", "각", "가가")[step], 1)
            4 -> input.finishComposingText()
            5 -> input.setSelection(1, 1)
            6 -> input.deleteSurroundingText(1, 0)
            7 -> {
                // Direct delivery exercises the platform's clipboard content
                // path without changing the user's clipboard.
                val data = ClipData.newPlainText("Test paste", "한")
                field.performReceiveContent(ContentInfo.Builder(data, ContentInfo.SOURCE_CLIPBOARD).build()) == null
            }
            8 -> input.setSelection(2, 2)
            9 -> input.commitText("a", 1) && input.commitText("b", 1)
            // 👩🏽‍💻 is a single cluster occupying seven UTF-16 positions.
            10 -> input.commitText("👩🏽‍💻", 1)
            11 -> input.setComposingText("닭", 1) && (plain || rotateConnection(field, input))
            12 -> input.setComposingText("달가", 1)
            13 -> input.finishComposingText()
            14 -> input.setSelection(12, 13)
            15 -> {
                val data = ClipData.newPlainText("Replacement", "🇰🇷")
                field.performReceiveContent(ContentInfo.Builder(data, ContentInfo.SOURCE_CLIPBOARD).build()) == null
            }
            16 -> {
                if (plain) {
                    reference.clearFocus()
                    (reference.parent as ViewGroup).removeView(reference)
                    host.post { baselineDone = true; ready() }
                    return
                }
                input.commitText("!", 1)
            }
            else -> {
                if (editable.toString() != "한가ab👩🏽‍💻달🇰🇷") fail("cancelable beforeinput") else setPhase("Next")
                return
            }
        }
        if (!ok) fail("operation rejected at " + step) else host.postDelayed({ run(field, step + 1) }, 75)
    }

    private fun fail(message: String) {
        if (failure.isEmpty()) failure = message
        setPhase("Failed")
    }
    private fun setPhase(value: String) {
        phase = value
        status.text = value
        save()
    }
    private fun save() {
        val origin = IntArray(2).also { host.getLocationOnScreen(it) }
        val trace = JSONObject().put("sha", activity.getString(dev.domport.R.string.domport_build_sha))
            .put("digest", digest).put("phase", phase).put("events", events).put("automated", automated)
            .put("rollover", rollover)
            .put("baseline", baseline).put("hosted", hosted).put("output", output).put("error", failure)
            .put("generation", host.generation).put("revision", host.revision)
            .put("same", first != null && host.nativeView(2) === first && host.nativeView(3) === second)
            .put("native", first?.text?.toString()).put("area", second?.text?.toString())
            .put("originX", origin[0]).put("originY", origin[1]).put("density", activity.resources.displayMetrics.density)
        val file = File(activity.filesDir, "ime.tmp")
        file.writeText(trace.toString())
        check(file.renameTo(File(activity.filesDir, "ime.json")))
    }
    override fun finish() { stopped = true }
}
