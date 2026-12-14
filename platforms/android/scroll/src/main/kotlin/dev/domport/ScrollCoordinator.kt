package dev.domport

import android.graphics.Matrix
import android.view.MotionEvent
import android.view.VelocityTracker
import android.view.View
import android.view.ViewConfiguration
import android.view.ViewGroup
import android.widget.OverScroller
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.roundToInt

/** All gesture arbitration, fling integration, clipping and sticky constraints
 * live on the UI looper. Script callbacks never gate a display frame. */
internal class ScrollCoordinator(
    private val host: DomportView,
    private val port: NativeRuntime,
    private val views: Map<Long, View>,
) : Runnable {
    private val configuration = ViewConfiguration.get(host.context)
    private val scroller = OverScroller(host.context)
    private val density get() = host.resources.displayMetrics.density
    private var plan: InputPlan? = null
    private val scrolls = mutableMapOf<Long, NativeViewport>()
    private var nativeCancelled = false
    private var overflowTarget: View? = null

    fun container(id: Long) = scrolls[id]?.content
    private var pins = emptyMap<Long, List<InputPlan.Row>>()
    private val applied = mutableMapOf<Long, Pair<Float, Float>>()
    private val ids = mutableMapOf<View, Long>()
    private val last = mutableMapOf<Long, Long>()
    private var sequence = 0L
    private var velocity: VelocityTracker? = null
    private var primary = -1
    private var startX = 0f
    private var startY = 0f
    private var lastX = 0f
    private var lastY = 0f
    private val dragDistance = DragDistance()
    private val releaseMotion = ReleaseMotion()
    private var lastTime = 0L
    private var target = 0L
    private var active = 0L
    private var axis = 0
    private var panSpace = PanSpace.identity
    private var intercept = false
    private val contacts = mutableMapOf<Int, NativePointer>()

    // Wrappers are not mounted DOM nodes. Retain them with their document,
    // undoing temporary pin transforms before the new input plan runs.
    fun park(): Map<Long, NativeViewport> {
        beforeMount()
        return scrolls.toMap()
    }

    fun restore(saved: Map<Long, NativeViewport>) {
        check(scrolls.isEmpty())
        scrolls.putAll(saved)
        afterMount()
    }

    fun clear(): List<NativeViewport> {
        val previous = scrolls.values.toList()
        host.removeCallbacks(this)
        scroller.forceFinished(true)
        velocity?.recycle()
        velocity = null
        contacts.clear()
        active = 0
        primary = -1
        target = 0
        intercept = false
        nativeCancelled = false
        overflowTarget = null
        scrolls.clear()
        host.allowsTouches = true
        applyCssClip(host, 0)
        host.cssClient = null
        plan = null
        pins = emptyMap()
        ids.clear()
        applied.clear()
        last.clear()
        sequence = 0
        return previous
    }

    fun beforeMount() {
        for (rows in pins.values) for (row in rows) views[row.view]?.translationZ = 0f
        for ((id, shift) in applied) {
            val view = views[id] ?: continue
            view.translationX -= shift.first
            view.translationY -= shift.second
        }
        applied.clear()
    }

    fun afterMount() {
        ids.clear()
        for ((id, view) in views) ids[view] = id
        for (owner in pins.keys) pin(owner)
    }

    // An IME can open a new scroll range while an editor is composing.
    // Inserting a viewport then would detach its children. Reserve a content
    // plane along editor paths before focus, using the current mounted tree.
    private fun editorAncestors(): Set<View> {
        var ancestors: MutableSet<View>? = null
        for (view in views.values) {
            if (view !is android.widget.EditText) continue
            val seen = ancestors ?: java.util.Collections.newSetFromMap(
                java.util.IdentityHashMap<View, Boolean>()
            ).also { ancestors = it }
            var parent = view.parent
            while (parent is View && seen.add(parent) && parent !== host) parent = parent.parent
        }
        return ancestors.orEmpty()
    }

    fun apply(next: InputPlan) {
        if (next.surface != host.surfaceId || next.generation != host.generation || next.revision != host.revision) return
        require(next.rows.values.all { it.view in views && (it.owner == 0L || it.owner in views) })
        beforeMount()
        val editors = editorAncestors()
        val scale = density
        fun InputPlan.Row.needsViewport(owner: NativeBox) = (flags and 3) != 0 &&
            (limit(0, scale) > 0 || limit(1, scale) > 0 || owner in editors)

        for ((id, container) in scrolls.toMap()) {
            val row = next.rows[id]
            if (container.owner !== views[id] || row?.needsViewport(container.owner) != true) {
                if (id == active) stop(false)
                container.detach()
                scrolls.remove(id)
                last.remove(id)
            }
        }
        val prior = plan
        plan = next
        pins = next.rows.values.filter { it.pinned }.groupBy { it.owner }
        for (id in prior?.rows?.keys.orEmpty()) {
            if (id !in next.rows) {
                val view = views[id]
                if (view is NativeBox) {
                    applyCssClip(view, 0)
                    view.cssClient = null
                    view.allowsTouches = true
                } else if (prior?.rows?.get(id)?.skipHit == true) view?.isClickable = true
                if (id == active) stop(false)
                last.remove(id)
            }
        }
        val changed = mutableListOf<Long>()
        for ((id, row) in next.rows) {
            val view = views.getValue(id)
            if (view !is NativeBox) {
                if (row.skipHit || prior?.rows?.get(id)?.skipHit == true) view.isClickable = !row.skipHit
                continue
            }
            val axes = (row.flags ushr 4) and 3
            applyCssClip(view, axes)
            view.cssClient = if (axes == 0 || view === host) null
                else CssFrame(row.clientLeft, row.clientTop, row.clientWidth, row.clientHeight)
            view.allowsTouches = !row.skipHit
            if (!row.needsViewport(view)) continue
            if (active == id && row.limit(axis, density) == 0) stop(false)
            val viewport = scrolls.getOrPut(id) { NativeViewport(id, view) }
            viewport.resize(row, density)
            // An older document turn can arrive while a newer native gesture
            // is moving. Respect new limits without rewinding its offset.
            val authoritative = next.through >= (last[id] ?: 0)
            val x = (if (authoritative) row.offset(0, density) else viewport.scrollX).coerceIn(0, row.limit(0, density))
            val y = (if (authoritative) row.offset(1, density) else viewport.scrollY).coerceIn(0, row.limit(1, density))
            if (x != viewport.scrollX || y != viewport.scrollY) {
                if (active == id) stop(false)
                viewport.requestOffset(x, y)
                if (viewport.isLayoutRequested || !viewport.isLaidOut) {
                    viewport.post {
                        if (scrolls[id] === viewport && next === plan) {
                            pin(id)
                            publish(id, "script")
                            publish(id, "end")
                        }
                    }
                } else changed.add(id)
            } else if (authoritative) {
                // The requested position already matches the visible one.
                // Drop any earlier script target waiting for first layout.
                viewport.cancelPending()
            }
        }
        afterMount()
        for (id in changed) { publish(id, "script"); publish(id, "end") }
        host.onScrollObservation?.invoke(ScrollObservation("plan", 1, next.through, System.nanoTime(), 0, 0f, 0f))
    }

    private fun pin(owner: Long) {
        val container = scrolls[owner] ?: return
        for (row in pins[owner].orEmpty()) {
            val view = views[row.view] ?: continue
            view.translationZ = density
            val dx = row.correction(0, container.scrollX, density)
            val dy = row.correction(1, container.scrollY, density)
            val previous = applied.put(row.view, dx to dy)
            view.translationX += dx - (previous?.first ?: 0f)
            view.translationY += dy - (previous?.second ?: 0f)
        }
    }

    private fun publish(id: Long, phase: String) {
        val view = scrolls[id] ?: return
        if (host.revision == 0L) return
        last[id] = ++sequence
        val tap = NativeTap(host.surfaceId, host.generation, host.revision, id,
            view.scrollX / density, view.scrollY / density, System.nanoTime())
        port.position(NativePosition(tap, sequence, phase == "end"))
        host.onScrollObservation?.invoke(ScrollObservation(phase, id, sequence,
            tap.monotonicNs, 0, tap.x, tap.y))
    }

    private fun move(x: Int, y: Int, phase: String) {
        val view = scrolls[active] ?: return
        val row = plan?.rows?.get(active) ?: return
        val nextX = if (axis == 0) x.coerceIn(0, row.limit(0, density)) else view.scrollX
        val nextY = if (axis == 1) y.coerceIn(0, row.limit(1, density)) else view.scrollY
        if (view.scrollX == nextX && view.scrollY == nextY) return
        view.scrollTo(nextX, nextY)
        pin(active)
        publish(active, phase)
    }

    private fun drag(dx: Float, dy: Float) {
        val view = scrolls[active] ?: return
        val row = plan?.rows?.get(active) ?: return
        val horizontal = axis == 0
        val position = if (horizontal) view.scrollX else view.scrollY
        val next = dragDistance.advance(position, panSpace.component(axis, dx, dy), row.limit(axis, density))
        move(if (horizontal) next else view.scrollX, if (horizontal) view.scrollY else next, "drag")
    }

    private fun stop(notify: Boolean) {
        dragDistance.reset()
        releaseMotion.reset()
        host.removeCallbacks(this)
        scroller.forceFinished(true)
        if (notify && active != 0L) publish(active, "end")
        active = 0
    }

    private fun release(event: MotionEvent) {
        val view = scrolls[active] ?: return stop(false)
        val row = plan?.rows?.get(active) ?: return stop(false)
        val tracker = velocity ?: return stop(true)
        val deltaX = lastX - event.x
        val deltaY = lastY - event.y
        // A final event can carry displacement that was never represented
        // by a MOVE. Consume it before choosing the native fling velocity.
        drag(deltaX, deltaY)
        val bound = configuration.scaledMaximumFlingVelocity.toFloat()
        tracker.computeCurrentVelocity(1000)
        val tracked = panSpace.velocity(axis, -tracker.getXVelocity(primary), -tracker.getYVelocity(primary), bound)
        val speed = releaseMotion.velocity(tracked, panSpace.component(axis, deltaX, deltaY),
            event.eventTime - lastTime, configuration.scaledTouchSlop,
            configuration.scaledMinimumFlingVelocity, bound)
        if (abs(speed) < configuration.scaledMinimumFlingVelocity) return stop(true)
        scroller.fling(view.scrollX, view.scrollY,
            if (axis == 0) speed.roundToInt() else 0, if (axis == 1) speed.roundToInt() else 0,
            0, row.limit(0, density), 0, row.limit(1, density))
        host.postOnAnimation(this)
    }

    override fun run() {
        if (active == 0L) return
        if (host.isAttachedToWindow && scroller.computeScrollOffset()) {
            move(scroller.currX, scroller.currY, "momentum")
            host.postOnAnimation(this)
        } else stop(true)
    }

    /** Reverse paint order with per-ancestor inverse transforms and offsets. */
    private fun hit(view: View, x: Float, y: Float, down: Boolean): Long? {
        val id = ids[view] ?: return null
        val row = plan?.rows?.get(id)
        if (view.visibility != View.VISIBLE) return null
        val insideX = x >= 0 && x < view.width
        val insideY = y >= 0 && y < view.height
        val clip = row?.flags ?: 0
        val edges = (view as? NativeBox)?.clientEdges
        val withinX = if (edges == null) insideX else x >= edges.left && x < edges.right
        val withinY = if (edges == null) insideY else y >= edges.top && y < edges.bottom
        if ((!withinX && clip and 16 != 0) || (!withinY && clip and 32 != 0)) {
            return if (insideX && insideY && row?.skipHit != true) id else null
        }
        val scroller = scrolls[id]
        val viewport = scroller ?: view
        val plane = scroller?.content ?: view
        if (plane is ViewGroup) for (pinned in listOf(true, false)) for (i in plane.childCount - 1 downTo 0) {
            val child = plane.getChildAt(i)
            if ((plan?.rows?.get(ids[child])?.pinned == true) != pinned) continue
            val point = floatArrayOf(x + viewport.scrollX - (scroller?.left ?: 0) - child.left,
                y + viewport.scrollY - (scroller?.top ?: 0) - child.top)
            if (!child.matrix.isIdentity) {
                val inverse = Matrix()
                if (!child.matrix.invert(inverse)) continue
                inverse.mapPoints(point)
            }
            hit(child, point[0], point[1], down)?.let {
                if (down && (!insideX || !insideY || (scroller != null && (!withinX || !withinY)))) {
                    overflowTarget = views[it]
                }
                return it
            }
        }
        return if (insideX && insideY && row?.skipHit != true) id else null
    }

    /** ViewGroup rejects points outside a child before checking that child's
     * descendants, even with clipChildren disabled. Only for visible overflow,
     * forward the original contact to the native target in its current local
     * coordinates. It retains its usual press, cancellation and click logic. */
    private fun deliver(event: MotionEvent, native: (MotionEvent) -> Boolean): Boolean {
        val recipient = overflowTarget ?: return native(event)
        val path = mutableListOf<View>()
        var view = recipient
        while (view !== host) {
            path.add(view)
            view = view.parent as? View ?: return true
        }
        val local = MotionEvent.obtain(event)
        try {
            for (child in path.asReversed()) {
                val parent = child.parent as View
                local.offsetLocation((parent.scrollX - child.left).toFloat(), (parent.scrollY - child.top).toFloat())
                if (!child.matrix.isIdentity) {
                    val inverse = Matrix()
                    if (!child.matrix.invert(inverse)) {
                        local.action = MotionEvent.ACTION_CANCEL
                        break
                    }
                    local.transform(inverse)
                }
            }
            return recipient.dispatchTouchEvent(local)
        } finally { local.recycle() }
    }

    private fun spaceOf(candidate: View): PanSpace? {
        var space = PanSpace.identity
        var cursor = candidate
        while (cursor !== host) {
            val matrix = cursor.matrix
            if (!matrix.isIdentity) {
                val m = FloatArray(9)
                matrix.getValues(m)
                space = space.under(m[Matrix.MSCALE_X].toDouble(), m[Matrix.MSKEW_X].toDouble(),
                    m[Matrix.MSKEW_Y].toDouble(), m[Matrix.MSCALE_Y].toDouble()) ?: return null
            }
            cursor = cursor.parent as? View ?: return null
        }
        return space
    }

    private fun owner(dx: Float, dy: Float): Long {
        val rows = plan?.rows ?: return 0
        var constrained = true
        var view = views[target]
        while (view != null) {
            val row = rows[ids[view]]
            if (row != null) {
                // A vertical pan in this box can be horizontal in its parent.
                val space = spaceOf(view) ?: return 0
                val localAxis = space.dominant(dx, dy)
                val delta = space.component(localAxis, dx, dy)
                val direction = (if (delta < 0) 1 else 2) shl (localAxis * 2)
                if (constrained && row.action and direction == 0) return 0
                val viewport = scrolls[row.view]
                val offset = if (localAxis == 0) viewport?.scrollX else viewport?.scrollY
                when (row.route(localAxis, delta, offset ?: 0, density)) {
                    InputPlan.Row.PanRoute.OUTSIDE -> Unit
                    InputPlan.Row.PanRoute.CHAIN -> constrained = false
                    InputPlan.Row.PanRoute.CONTAIN -> return 0
                    InputPlan.Row.PanRoute.SCROLL -> {
                        if (viewport == null) return 0
                        axis = localAxis
                        panSpace = space
                        return row.view
                    }
                }
            }
            view = view.parent as? View
        }
        return 0
    }

    private fun pointer(event: MotionEvent, index: Int, phase: Int) {
        val pointer = event.getPointerId(index) + 1
        if (phase != 1 && pointer !in contacts) return
        val x = event.getX(index)
        val y = event.getY(index)
        val initial = phase == 1 && event.getPointerId(index) == primary
        val view = hit(host, x, y, initial) ?: if (phase == 1) return else 1L
        if (initial) target = view
        val device = when (event.getToolType(index)) {
            MotionEvent.TOOL_TYPE_MOUSE -> 3
            MotionEvent.TOOL_TYPE_STYLUS, MotionEvent.TOOL_TYPE_ERASER -> 2
            else -> 1
        }
        val tap = NativeTap(host.surfaceId, host.generation, host.revision, view,
            x / density, y / density, event.eventTime * 1_000_000L)
        val sample = NativePointer(tap, pointer, phase, device,
            if (phase >= 3) 0 else max(1, event.buttonState),
            if (phase >= 3) 0f else event.getPressure(index).coerceIn(0f, 1f),
            max(1f, event.getTouchMajor(index) / density), max(1f, event.getTouchMinor(index) / density))
        if (phase >= 3) contacts.remove(pointer) else contacts[pointer] = sample
        port.pointer(sample)
    }

    private fun cancel(time: Long) {
        for (sample in contacts.values) {
            port.pointer(sample.copy(hit = sample.hit.copy(monotonicNs = time),
                phase = 4, buttons = 0, pressure = 0f))
        }
        contacts.clear()
    }

    // The first sample outside touch slop can be the final UP. Decide
    // ownership before forwarding it, without synthesizing a MOVE. Only
    // drag() or release() may consume the displacement.
    private fun recognizePan(event: MotionEvent, x: Float, y: Float, native: (MotionEvent) -> Boolean) {
        if (intercept) return
        val dx = x - startX
        val dy = y - startY
        if (max(abs(dx), abs(dy)) <= configuration.scaledTouchSlop) return
        active = owner(dx, dy)
        if (active != 0L) {
            intercept = true
            cancel(event.eventTime * 1_000_000L)
            host.parent?.requestDisallowInterceptTouchEvent(true)
        }
        // A touch-action:none drag remains visible to JS without turning
        // into a native click. Leave unclaimed editor selection to Android.
        if (!nativeCancelled && (intercept || views[target] !is android.widget.EditText)) {
            nativeCancelled = true
            val cancellation = MotionEvent.obtain(event)
            try {
                cancellation.action = MotionEvent.ACTION_CANCEL
                deliver(cancellation, native)
            } finally {
                cancellation.recycle()
            }
        }
    }

    /** Send ACTION_CANCEL to Android exactly when a pan takes ownership.
     * Native click and accessibility activation remain the only tap sources. */
    fun dispatch(event: MotionEvent, native: (MotionEvent) -> Boolean): Boolean {
        if (host.revision == 0L) return native(event)
        val action = event.actionMasked
        val index = event.actionIndex
        if (action == MotionEvent.ACTION_DOWN) {
            stop(true)
            cancel(event.eventTime * 1_000_000L)
            velocity?.recycle()
            velocity = VelocityTracker.obtain()
            primary = event.getPointerId(index)
            target = 0
            overflowTarget = null
            startX = event.x
            startY = event.y
            lastX = startX
            lastY = startY
            lastTime = event.eventTime
            intercept = false
            nativeCancelled = false
        }
        velocity?.addMovement(event)
        when (action) {
            MotionEvent.ACTION_DOWN, MotionEvent.ACTION_POINTER_DOWN -> if (!intercept) pointer(event, index, 1)
            MotionEvent.ACTION_MOVE -> {
                val current = event.findPointerIndex(primary)
                if (current >= 0) {
                    val x = event.getX(current)
                    val y = event.getY(current)
                    recognizePan(event, x, y, native)
                    if (intercept) {
                        // The first accepted motion includes the distance
                        // accumulated before the recognizer crossed slop.
                        releaseMotion.move(panSpace.component(axis, lastX - x, lastY - y), event.eventTime - lastTime)
                        drag(lastX - x, lastY - y)
                        lastX = x
                        lastY = y
                        lastTime = event.eventTime
                    }
                }
                if (!intercept) for (i in 0 until event.pointerCount) pointer(event, i, 2)
            }
            MotionEvent.ACTION_POINTER_UP, MotionEvent.ACTION_UP -> {
                if (action == MotionEvent.ACTION_UP && event.getPointerId(index) == primary) {
                    recognizePan(event, event.x, event.y, native)
                }
                if (!intercept) pointer(event, index, 3)
                if (action == MotionEvent.ACTION_UP && intercept) release(event)
                if (action == MotionEvent.ACTION_POINTER_UP && event.getPointerId(index) == primary) {
                    val next = if (index == 0) 1 else 0
                    primary = event.getPointerId(next)
                    startX = event.getX(next)
                    startY = event.getY(next)
                    lastX = startX
                    lastY = startY
                    lastTime = event.eventTime
                    releaseMotion.reset()
                    velocity?.clear()
                }
            }
            MotionEvent.ACTION_CANCEL -> { cancel(event.eventTime * 1_000_000L); stop(true) }
        }
        val consumed = intercept || nativeCancelled || deliver(event, native)
        if (action == MotionEvent.ACTION_UP || action == MotionEvent.ACTION_CANCEL) {
            primary = -1
            overflowTarget = null
            velocity?.recycle()
            velocity = null
            intercept = false
            nativeCancelled = false
        }
        return consumed
    }
}
