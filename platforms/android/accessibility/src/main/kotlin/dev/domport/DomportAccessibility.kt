@file:Suppress("DEPRECATION") // Keep the API 24 AccessibilityNodeInfo contract.
package dev.domport

import android.graphics.Rect
import android.os.Build
import android.os.Bundle
import android.view.MotionEvent
import android.view.View
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityManager
import android.view.accessibility.AccessibilityNodeInfo
import android.view.accessibility.AccessibilityNodeProvider
import android.widget.EditText
import dev.domport.AccessibilityPlan.Entry
import dev.domport.SemanticAction as Action
import dev.domport.SemanticState as State

/** Stable virtual IDs are allocated independently of Android render views.
 * They are never reissued after removal, including across document reloads. */
internal class DomportAccessibility(private val host: DomportView, private val runtime: NativeRuntime) :
    AccessibilityNodeProvider() {
    private val manager = host.context.getSystemService(AccessibilityManager::class.java)
    private val scale get() = host.resources.displayMetrics.density
    private var plan: AccessibilityPlan? = null
    private var next = 1
    private var rows = emptyMap<Int, Entry>()
    private var ids = emptyMap<Long, Int>()
    private var order = emptyList<Int>()
    private var indices = emptyMap<Int, Int>()
    private var focused: Int? = null
    private var hovering: Int? = null
    val focusedNode: Long? get() = rows[focused]?.node
    val installed get() = plan != null
    val hasEntries get() = order.isNotEmpty()
    fun traversal() = order.toList()

    fun clear() {
        plan = null
        rows = emptyMap()
        ids = emptyMap()
        order = emptyList()
        indices = emptyMap()
        focused = null
        hovering = null
    }

    fun apply(snapshot: AccessibilityPlan) {
        if (snapshot.surface != host.surfaceId || snapshot.generation != host.generation ||
            snapshot.revision != host.revision || snapshot.sequence <= (plan?.sequence ?: 0)) return
        val updated = LinkedHashMap<Int, Entry>()
        val previous = rows
        for (row in snapshot.entries) {
            val id = ids[row.node] ?: next++.also { check(it > 0) }
            updated[id] = row
        }
        val lost = focused?.takeIf { it !in updated }
        val oldIndex = indices[lost]
        if (lost != null) announce(lost, AccessibilityEvent.TYPE_VIEW_ACCESSIBILITY_FOCUS_CLEARED)
        if (oldIndex != null) {
            focused = order.drop(oldIndex + 1).firstOrNull { it in updated }
                ?: order.take(oldIndex).lastOrNull { it in updated }
        }
        if (hovering !in updated) hovering = null
        plan = snapshot
        rows = updated
        ids = rows.entries.associate { it.value.node to it.key }
        order = updated.keys.toList()
        indices = order.withIndex().associate { it.value to it.index }
        if (lost != null) focused?.let { announce(it, AccessibilityEvent.TYPE_VIEW_ACCESSIBILITY_FOCUSED) }
        if (manager?.isEnabled == true) {
            val change = AccessibilityEvent.obtain(AccessibilityEvent.TYPE_WINDOW_CONTENT_CHANGED)
            change.contentChangeTypes = AccessibilityEvent.CONTENT_CHANGE_TYPE_SUBTREE
            change.setSource(host)
            change.packageName = host.context.packageName
            change.className = host.javaClass.name
            host.parent?.requestSendAccessibilityEvent(host, change)
            for ((id, row) in rows) {
                val old = previous[id] ?: continue
                if (row.has(State.POLITE or State.ASSERTIVE) &&
                    (row.name != old.name || row.value != old.value)) {
                    announce(id, AccessibilityEvent.TYPE_WINDOW_CONTENT_CHANGED)
                }
            }
        }
        observe("installed", focused)
    }

    private fun observe(phase: String, virtual: Int?, action: Int = 0) {
        val entry = rows[virtual]
        host.onAccessibilityObservation?.invoke(AccessibilityObservation(
            phase, plan?.sequence ?: 0L, entry?.node ?: 0L, entry?.view ?: 0L, action))
    }

    private fun bounds(info: AccessibilityNodeInfo, local: Rect) {
        info.setBoundsInParent(local)
        val position = IntArray(2).also { host.getLocationOnScreen(it) }
        val screen = Rect(local).apply { offset(position[0], position[1]) }
        val visible = Rect()
        info.isVisibleToUser = host.isShown && host.getGlobalVisibleRect(visible) && Rect.intersects(visible, screen)
        info.setBoundsInScreen(screen)
    }

    override fun createAccessibilityNodeInfo(virtualViewId: Int): AccessibilityNodeInfo? {
        if (!installed || plan?.generation != host.generation) return null
        if (virtualViewId == HOST_VIEW_ID) {
            return AccessibilityNodeInfo.obtain(host).apply {
                packageName = host.context.packageName
                className = host.javaClass.name
                (host.parentForAccessibility as? View)?.let { setParent(it) }
                isEnabled = true
                bounds(this, Rect(0, 0, host.width, host.height))
                order.forEach { addChild(host, it) }
            }
        }
        val row = rows[virtualViewId] ?: return null
        val editor = if (row.role == SemanticRole.EDITOR) host.nativeView(row.view) as? EditText else null
        val info = AccessibilityNodeInfo.obtain(host, virtualViewId)
        info.setParent(host)
        info.packageName = host.context.packageName
        info.className = "android.widget." + row.role.nativeClass
        info.viewIdResourceName = host.context.packageName + ":id/domport_" + row.node
        info.isEnabled = !row.has(State.DISABLED)
        info.isFocusable = true
        info.isFocused = editor?.isFocused ?: row.has(State.FOCUSED)
        info.isAccessibilityFocused = virtualViewId == focused
        info.isSelected = row.has(State.SELECTED or State.PRESSED or State.CURRENT)
        info.isCheckable = row.role in setOf(SemanticRole.CHECKBOX, SemanticRole.RADIO, SemanticRole.SWITCH)
        info.isChecked = row.has(State.CHECKED)
        info.isEditable = editor != null && !row.has(State.READ_ONLY or State.DISABLED)
        info.isMultiLine = row.has(State.MULTILINE)
        info.isContentInvalid = row.has(State.INVALID)
        info.isPassword = row.has(State.SECURE)
        info.isClickable = row.permits(Action.ACTIVATE or Action.FOCUS)
        info.isScrollable = row.permits(Action.FORWARD or Action.BACKWARD)
        info.liveRegion = when {
            row.has(State.ASSERTIVE) -> View.ACCESSIBILITY_LIVE_REGION_ASSERTIVE
            row.has(State.POLITE) -> View.ACCESSIBILITY_LIVE_REGION_POLITE
            else -> View.ACCESSIBILITY_LIVE_REGION_NONE
        }
        val state = buildList {
            if (row.has(State.MIXED)) add("Mixed")
            if (row.has(State.EXPANDED)) add("Expanded")
            if (row.has(State.COLLAPSED)) add("Collapsed")
            if (row.has(State.REQUIRED)) add("Required")
            if (row.has(State.READ_ONLY)) add("Read only")
            if (row.role == SemanticRole.LINK) add("Link")
        }.joinToString(", ")
        if (Build.VERSION.SDK_INT >= 30 && state.isNotEmpty()) info.stateDescription = state
        val hint = listOf(row.hint, if (Build.VERSION.SDK_INT < 30) state else "")
            .filter { it.isNotEmpty() }.joinToString(", ")
        if (Build.VERSION.SDK_INT >= 26 && hint.isNotEmpty()) info.hintText = hint
        if (Build.VERSION.SDK_INT >= 28) {
            info.isHeading = row.role == SemanticRole.HEADING
            info.isScreenReaderFocusable = true
        }
        if (row.role == SemanticRole.TEXT || row.role == SemanticRole.HEADING ||
            row.role == SemanticRole.STATUS || row.role == SemanticRole.ALERT) {
            info.text = row.name
        } else {
            info.contentDescription = if (Build.VERSION.SDK_INT >= 26 || hint.isEmpty()) row.name
                else listOf(row.name, hint).joinToString(", ")
            if (!info.isPassword) info.text = editor?.text?.toString() ?: row.value
        }
        if (editor != null) {
            info.inputType = editor.inputType
            info.setTextSelection(editor.selectionStart, editor.selectionEnd)
            if (info.isEnabled) {
                info.addAction(if (info.isFocused) AccessibilityNodeInfo.ACTION_CLEAR_FOCUS else AccessibilityNodeInfo.ACTION_FOCUS)
                info.addAction(AccessibilityNodeInfo.ACTION_SET_SELECTION)
                if (info.isEditable) {
                    info.addAction(AccessibilityNodeInfo.ACTION_SET_TEXT)
                    info.addAction(AccessibilityNodeInfo.ACTION_PASTE)
                    if (!info.isPassword) info.addAction(AccessibilityNodeInfo.ACTION_CUT)
                }
                if (!info.isPassword) info.addAction(AccessibilityNodeInfo.ACTION_COPY)
            }
        }
        info.addAction(if (info.isAccessibilityFocused) AccessibilityNodeInfo.ACTION_CLEAR_ACCESSIBILITY_FOCUS
            else AccessibilityNodeInfo.ACTION_ACCESSIBILITY_FOCUS)
        if (info.isClickable) info.addAction(AccessibilityNodeInfo.ACTION_CLICK)
        if (row.permits(Action.INCREMENT or Action.FORWARD)) info.addAction(AccessibilityNodeInfo.ACTION_SCROLL_FORWARD)
        if (row.permits(Action.DECREMENT or Action.BACKWARD)) info.addAction(AccessibilityNodeInfo.ACTION_SCROLL_BACKWARD)
        val index = indices.getValue(virtualViewId)
        if (index > 0) info.setTraversalAfter(host, order[index - 1])
        if (index + 1 < order.size) info.setTraversalBefore(host, order[index + 1])
        bounds(info, row.frame.rect(scale))
        if (row.fragments.isNotEmpty()) {
            info.extras.putParcelableArray("dev.domport.text.bounds", row.fragments.map { it.rect(scale) }.toTypedArray())
        }
        return info
    }

    override fun findFocus(focus: Int): AccessibilityNodeInfo? {
        val selected = when (focus) {
            AccessibilityNodeInfo.FOCUS_ACCESSIBILITY -> focused
            AccessibilityNodeInfo.FOCUS_INPUT -> rows.entries.firstOrNull { it.value.has(State.FOCUSED) }?.key
            else -> null
        }
        return selected?.let { createAccessibilityNodeInfo(it) }
    }

    override fun findAccessibilityNodeInfosByText(text: String, virtualViewId: Int): List<AccessibilityNodeInfo> =
        rows.entries.filter { (id, entry) ->
            (virtualViewId == HOST_VIEW_ID || id == virtualViewId) && (entry.name.contains(text, true) ||
                (!entry.has(State.SECURE) && entry.value.contains(text, true)))
        }.mapNotNull { createAccessibilityNodeInfo(it.key) }

    private fun announce(id: Int, type: Int) {
        if (manager?.isEnabled != true || host.parent == null) return
        val row = rows[id] ?: return
        val event = AccessibilityEvent.obtain(type)
        event.setSource(host, id)
        event.packageName = host.context.packageName
        event.className = "android.widget." + row.role.nativeClass
        event.contentDescription = row.name
        event.isEnabled = !row.has(State.DISABLED)
        if (type == AccessibilityEvent.TYPE_WINDOW_CONTENT_CHANGED) {
            event.contentChangeTypes = AccessibilityEvent.CONTENT_CHANGE_TYPE_CONTENT_DESCRIPTION
        }
        host.parent.requestSendAccessibilityEvent(host, event)
    }

    fun hover(event: MotionEvent): Boolean {
        if (manager?.isTouchExplorationEnabled != true || plan == null) return false
        val id = when (event.actionMasked) {
            MotionEvent.ACTION_HOVER_ENTER, MotionEvent.ACTION_HOVER_MOVE ->
                order.lastOrNull { rows.getValue(it).frame.rect(scale).contains(event.x.toInt(), event.y.toInt()) }
            MotionEvent.ACTION_HOVER_EXIT -> null
            else -> return false
        }
        if (id != hovering) {
            id?.let { announce(it, AccessibilityEvent.TYPE_VIEW_HOVER_ENTER) }
            hovering?.let { announce(it, AccessibilityEvent.TYPE_VIEW_HOVER_EXIT) }
            hovering = id
        }
        return true
    }

    override fun performAction(virtualViewId: Int, action: Int, arguments: Bundle?): Boolean {
        val row = rows[virtualViewId] ?: return false
        val snapshot = plan ?: return false
        if (snapshot.generation != host.generation || snapshot.revision != host.revision) return false
        when (action) {
            AccessibilityNodeInfo.ACTION_ACCESSIBILITY_FOCUS -> {
                if (focused == virtualViewId) return false
                focused?.let { announce(it, AccessibilityEvent.TYPE_VIEW_ACCESSIBILITY_FOCUS_CLEARED) }
                focused = virtualViewId
                announce(virtualViewId, AccessibilityEvent.TYPE_VIEW_ACCESSIBILITY_FOCUSED)
                observe("focus", virtualViewId)
                return true
            }
            AccessibilityNodeInfo.ACTION_CLEAR_ACCESSIBILITY_FOCUS -> {
                if (focused != virtualViewId) return false
                focused = null
                announce(virtualViewId, AccessibilityEvent.TYPE_VIEW_ACCESSIBILITY_FOCUS_CLEARED)
                observe("blur", virtualViewId)
                return true
            }
        }
        if (row.has(State.DISABLED)) return false
        val code = when (action) {
            AccessibilityNodeInfo.ACTION_CLICK -> if (row.role == SemanticRole.EDITOR) Action.FOCUS else Action.ACTIVATE
            AccessibilityNodeInfo.ACTION_FOCUS -> Action.FOCUS
            AccessibilityNodeInfo.ACTION_SCROLL_FORWARD -> if (row.role == SemanticRole.SLIDER) Action.INCREMENT else Action.FORWARD
            AccessibilityNodeInfo.ACTION_SCROLL_BACKWARD -> if (row.role == SemanticRole.SLIDER) Action.DECREMENT else Action.BACKWARD
            else -> {
                if (row.role != SemanticRole.EDITOR || action !in editorActions) return false
                if (row.has(State.SECURE) && (action == AccessibilityNodeInfo.ACTION_COPY ||
                    action == AccessibilityNodeInfo.ACTION_CUT)) return false
                if (row.has(State.READ_ONLY) && action in modifying) return false
                val editor = host.nativeView(row.view) as? EditText ?: return false
                if (!editor.isFocused) return false
                return editor.performAccessibilityAction(action, arguments)
            }
        }
        if (!row.permits(code)) return false
        val time = System.nanoTime()
        runtime.afterEditorPublication(snapshot.generation) dispatch@{
            val current = plan ?: return@dispatch
            if (current.surface != snapshot.surface || current.generation != snapshot.generation ||
                current.revision != snapshot.revision || current.generation != host.generation ||
                current.revision != host.revision || !row.sameTarget(rows[virtualViewId])) return@dispatch
            runtime.accessibility(AccessibilityRequest(current.surface, current.generation,
                current.revision, current.sequence, row.node, time, code))
            observe("action", virtualViewId, code)
        }
        return true
    }

    private companion object {
        val modifying = setOf(AccessibilityNodeInfo.ACTION_SET_TEXT, AccessibilityNodeInfo.ACTION_PASTE,
            AccessibilityNodeInfo.ACTION_CUT)
        val editorActions = modifying + setOf(AccessibilityNodeInfo.ACTION_CLEAR_FOCUS,
            AccessibilityNodeInfo.ACTION_SET_SELECTION, AccessibilityNodeInfo.ACTION_COPY)
    }
}
