package dev.domport.example

import android.app.Activity
import android.os.Process
import android.text.Editable
import android.text.InputType
import android.text.TextWatcher
import android.view.View
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.TextView
import dev.domport.DomportView
import dev.domport.NativeRuntime
import dev.domport.RuntimeObservation
import dev.domport.inspectFramework
import dev.domport.loadFrameworkFixture
import org.json.JSONArray
import org.json.JSONObject
import java.io.File

/** Only in the fixture APK. Every element under host is a normal SDK mount. */
fun createSession(activity: Activity, host: DomportView, status: TextView): PlaygroundSession =
    FrameworkProbe(activity, host, status)

private class FrameworkProbe(
    private val activity: Activity,
    private val host: DomportView,
    private val phase: TextView
) : PlaygroundSession {
    override val title = "Domport frameworks"
    private val runtime = NativeRuntime(observe = ::observe)
    private val name = requireNotNull(activity.intent.getStringExtra("fixture"))
    private val records = JSONArray()
    private val events = JSONArray()
    private val initial = mutableMapOf<String, View>()
    private var documentThread = 0
    private var stackSize = 0L
    private var released = false
    private var lastRevision = 0L
    private val scale get() = activity.resources.displayMetrics.density

    override fun start() {
        require(name.matches(Regex("(react|vue)-(client|hydrate)")))
        host.onError = { fail(it.code) }
        host.onApplied = {
            event("mount", "generation" to it.generation, "revision" to it.revision)
        }
        host.onTap = {
            event("tap", "generation" to it.generation, "revision" to it.revision,
                "ns" to it.monotonicNs.toString(), "x" to it.x, "y" to it.y, "id" to it.viewId)
        }
        host.attach(runtime)
        val bytes = activity.assets.open("$name.json").use { it.readBytes() }
        runtime.loadFrameworkFixture(bytes)
    }

    private fun event(kind: String, vararg values: Pair<String, Any>) {
        events.put(JSONObject(mapOf(*values)).put("event", kind))
    }

    private fun observe(row: RuntimeObservation) {
        try {
            when (row.type) {
                "loaded" -> {
                    documentThread = row.values["documentThread"] as Int
                    event("commit", "generation" to row.generation)
                }
                "delivery" -> events.put(JSONObject(row.values).put("event", "delivery")
                    .put("generation", row.generation))
                "ack" -> {
                    check(row.values["released"] == true)
                    event("ack", "generation" to row.generation, "revision" to row.values.getValue("revision"))
                }
                "idle" -> if (host.revision > lastRevision) {
                    lastRevision = host.revision
                    runtime.inspectFramework(row.generation)
                }
                "framework" -> {
                    stackSize = row.values["stackSize"] as Long
                    inspect(JSONObject(row.values["snapshot"] as String))
                }
                "stale-input" -> fail("Stale input")
                "closed" -> {
                    check(host.childCount == 0 && initial.values.none { it.isAttachedToWindow })
                    event("closed", "status" to row.values.getValue("status"))
                    save("closed")
                }
            }
        } catch (error: Exception) { fail(error.toString()) }
    }

    private fun View.screen(): IntArray = IntArray(2).also { getLocationOnScreen(it) }

    private fun center(view: View): JSONArray {
        val position = view.screen()
        return JSONArray().put(position[0] + view.width / 2).put(position[1] + view.height / 2)
    }

    private fun inspect(snapshot: JSONObject) {
        val nodes = snapshot.getJSONObject("nodes")
        val native = JSONObject()
        val origin = host.screen()
        for (key in listOf("action", "hint", "note")) {
            val id = nodes.getJSONObject(key).getLong("id")
            val view = checkNotNull(host.nativeView(id)) { "No mounted view $key" }
            val position = view.screen()
            check(view === initial.getOrPut(key) { view } && view.isAttachedToWindow) { "Replaced $key" }
            native.put(key, JSONObject().put("id", id)
                .put("object", System.identityHashCode(view).toString())
                .put("x", (position[0] - origin[0]) / scale)
                .put("y", (position[1] - origin[1]) / scale)
                .put("width", view.width / scale).put("height", view.height / scale)
                .put("center", center(view)))
        }
        check(initial["action"] is Button)
        val editor = initial["note"] as EditText
        val label = if (snapshot.isNull("report")) {
            editor.showSoftInputOnFocus = false
            editor.inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS
            editor.addTextChangedListener(object : TextWatcher {
                override fun beforeTextChanged(s: CharSequence?, start: Int, count: Int, after: Int) {}
                override fun onTextChanged(s: CharSequence?, start: Int, before: Int, count: Int) {}
                override fun afterTextChanged(s: Editable?) {
                    if (!released && s.toString() == "preserved") {
                        released = true
                        event("typed", "editor" to s.toString(), "focused" to editor.hasFocus())
                        runtime.inspectFramework(host.generation, s.toString())
                    }
                }
            })
            "server"
        } else "count" + snapshot.getJSONObject("report").getJSONArray("clicks").length()
        records.put(JSONObject().put("phase", label).put("revision", host.revision)
            .put("snapshot", snapshot).put("native", native)
            .put("editor", editor.text.toString()).put("focused", editor.hasFocus()))
        save(label)
    }

    private fun fail(reason: String) {
        event("failed", "why" to reason)
        save("failed")
    }

    private fun save(label: String) {
        val bar = host.parent as LinearLayout
        val close = bar.getChildAt(bar.childCount - 1)
        val trace = JSONObject().put("phase", label).put("name", name)
            .put("uiThread", Process.myTid()).put("documentThread", documentThread)
            .put("stackSize", stackSize).put("events", events).put("records", records)
            .put("close", center(close)).put("sha", activity.getString(dev.domport.R.string.domport_build_sha))
        val tmp = File(activity.filesDir, "$name.tmp")
        tmp.writeText(trace.toString())
        check(tmp.renameTo(File(activity.filesDir, "$name.json")))
        phase.text = "$name $label"
    }

    override fun finish() {}
}
