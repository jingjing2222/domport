package dev.domport.example

import android.accessibilityservice.AccessibilityServiceInfo
import android.graphics.Rect
import android.view.ViewTreeObserver
import android.widget.ScrollView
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
    private var scheduled = 0L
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
            "screenReader" to talkBack(), "sequence" to event.sequence, "revision" to host.revision))
        if (event.phase != "installed" || app.closed || stage == 3) return
        val revision = host.revision
        val generation = host.generation
        val sequence = event.sequence
        scheduled = sequence
        // The native scroll plane is measured after the input and accessibility
        // plans have been installed. Read both in a single main-thread frame.
        val observer = host.viewTreeObserver
        observer.addOnPreDrawListener(object : ViewTreeObserver.OnPreDrawListener {
            override fun onPreDraw(): Boolean {
                if (observer.isAlive) observer.removeOnPreDrawListener(this)
                if (scheduled == sequence && generation == host.generation && revision == host.revision &&
                    app.phase == "reader" && !app.closed) snapshot()
                return true
            }
        })
        host.invalidate()
    }

    @Suppress("DEPRECATION")
    private fun snapshot() {
        if (stage == 3 || app.closed) return
        val provider = host.accessibilityNodeProvider ?: return
        val viewport = host.getChildAt(0) as? ScrollView
        if (host.nativeView(1) !== host || host.childCount != 1 || viewport == null ||
            viewport.childCount != 1) return app.stop("reader-viewport")
        val content = viewport.getChildAt(0)
        val location = IntArray(2).also { host.getLocationOnScreen(it) }
        val geometry = data("sequence" to scheduled,
            "screen" to JSONArray(listOf(location[0], location[1], host.width, host.height)),
            "client" to JSONArray(listOf(viewport.width, viewport.height)),
            "content" to JSONArray(listOf(content.width, content.height)))
        // During IME resize an old input plan can still size the native
        // client. Keep that sample and wait for a new install within the
        // original deadline, before consulting any semantic node or action.
        if (viewport.width != host.width || viewport.height != host.height) {
            app.record("reader-resize", data("stage" to stage, "revision" to host.revision,
                "viewport" to geometry))
            return
        }
        val prefix = host.context.packageName + ":id/domport_"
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
                node.className == "android.widget.ScrollView" -> "scroll"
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
            val owner = node.viewIdResourceName?.takeIf { it.startsWith(prefix) }
                ?.removePrefix(prefix)?.toLongOrNull()
            val row = data("id" to owner, "name" to label.takeIf { names.contains(it) }, "role" to role,
                "disabled" to !node.isEnabled, "selected" to node.isSelected, "checked" to node.isChecked,
                "value7" to (node.text?.toString() == "7"), "value3" to (node.text?.toString() == "3"),
                "frame" to JSONArray(listOf(bounds.left, bounds.top, bounds.width(), bounds.height())))
            if (role == "scroll") {
                row.put("blank", node.text.isNullOrEmpty() && node.contentDescription.isNullOrEmpty())
                row.put("scrollable", node.isScrollable)
                row.put("forward", node.actionList.any { it.id == Info.ACTION_SCROLL_FORWARD })
                row.put("backward", node.actionList.any { it.id == Info.ACTION_SCROLL_BACKWARD })
            }
            rows.put(row)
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
        app.record("hierarchy", data("viewport" to geometry, "stage" to stage, "nodes" to rows, "screenReader" to talkBack(),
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
