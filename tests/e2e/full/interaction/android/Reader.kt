package dev.domport.example

import android.accessibilityservice.AccessibilityServiceInfo
import android.graphics.Rect
import android.view.accessibility.AccessibilityManager
import android.view.accessibility.AccessibilityNodeInfo as Info
import dev.domport.AccessibilityObservation
import org.json.JSONArray
import org.json.JSONObject

internal class Reader(val app: Interaction) {
    private val host get() = app.host
    private val manager = app.activity.getSystemService(AccessibilityManager::class.java)
    private val stages = listOf("Waiting", "Saved 7", "Updated 2 7")
    private var stage = 0
    private var original = -1
    private fun talkBack(): Boolean = manager?.isTouchExplorationEnabled == true &&
        manager.getEnabledAccessibilityServiceList(AccessibilityServiceInfo.FEEDBACK_SPOKEN).any {
            it.resolveInfo?.serviceInfo?.packageName in setOf(
                "com.google.android.marvin.talkback", "com.samsung.android.accessibility.talkback")
        }
    fun start(): Boolean {
        if (app.automatic != null) {
            app.status.text = "Testing accessibility actions"
            return true
        }
        app.status.text = "With TalkBack, find Your name, enter 7, activate Save reader and then Save again."
        return talkBack()
    }
    fun observe(event: AccessibilityObservation) {
        app.record("access", data("operation" to event.phase, "node" to event.node, "action" to event.action,
            "screenReader" to talkBack()))
        if (event.phase == "installed") snapshot()
    }
    fun mounted() { host.post { if (app.phase == "reader") snapshot() } }

    @Suppress("DEPRECATION")
    private fun snapshot() {
        if (stage == 3 || app.closed) return
        val provider = host.accessibilityNodeProvider ?: return
        val rows = JSONArray()
        var button = -1
        var editor = -1
        var seen = false
        for (id in host.accessibilityTraversal()) {
            val node = provider.createAccessibilityNodeInfo(id) ?: return
            val bounds = Rect().also { node.getBoundsInScreen(it) }
            val label = node.contentDescription?.toString()?.takeIf { it.isNotEmpty() } ?: node.text?.toString().orEmpty()
            if (label == stages[stage]) seen = true
            if (label == "Your name") editor = id
            if (label == "Save reader" || label == "Save again") button = id
            val state = node.stateDescription?.toString()
            val role = when {
                node.className == "android.widget.EditText" -> "editor"
                node.isHeading -> "heading"
                state == "Link" -> "link"
                node.className == "android.widget.Button" -> "button"
                node.className == "android.widget.CheckBox" -> "checkbox"
                node.className == "android.widget.SeekBar" -> "slider"
                else -> "text"
            }
            // Only record canonical labels, known state and fixed value checks.
            val names = listOf("Reader list","Your name","Save reader","Save again","Unavailable",
                "Reminders","Number of copies","Privacy","안녕 World שלום") + stages
            rows.put(data("name" to label.takeIf { names.contains(it) }, "role" to role,
                "disabled" to !node.isEnabled, "selected" to node.isSelected, "checked" to node.isChecked,
                "value7" to (node.text?.toString() == "7"), "value3" to (node.text?.toString() == "3"),
                "frame" to JSONArray(listOf(bounds.left, bounds.top, bounds.width(), bounds.height()))))
            node.recycle()
        }
        if (!seen || button < 0) {
            if (app.automatic != null) {
                app.record("awaiting", data("stage" to stage, "button" to (button >= 0),
                    "expectedLabel" to seen, "revision" to host.revision, "nodes" to rows))
            }
            return
        }
        if (stage == 0) original = button
        app.record("hierarchy", data("stage" to stage, "nodes" to rows, "screenReader" to talkBack(),
            "same" to (button == original), "hasView" to (host.nativeView(5) != null),
            "focused" to (host.accessibilityFocusedNode ?: 0L), "revision" to host.revision))
        stage++
        if (app.automatic != null) app.automatic.onReader(stage, editor, button)
        else if (stage == 3) {
            app.status.text = "Confirm you used TalkBack to find the field, enter 7 and save twice."
            app.button("I used TalkBack") {
                app.record("confirmed", data("service" to "TalkBack", "enabled" to talkBack()))
                app.stop("complete")
            }
        }
    }
}
