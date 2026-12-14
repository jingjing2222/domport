package dev.domport

import android.view.MotionEvent
import android.view.ViewGroup
import android.widget.ScrollView

/** ScrollView requires a single child. Keep CSS children on an absolute
 * content plane and preserve all mounted view identities when overflow
 * changes. Gestures are arbitrated once, at the surface, before scrolling. */
internal class NativeViewport(val node: Long, val owner: NativeBox) : ScrollView(owner.context) {
    val content = NativeBox(owner.context)
    private var contentWidth = 0
    private var contentHeight = 0
    private var pendingX: Int? = null
    private var pendingY: Int? = null
    private var viewportFrame: CssFrame? = null
    private var rangeX = 0
    private var rangeY = 0

    init {
        // NativeBox owns the individual CSS clipping axes.
        clipChildren = false
        clipToPadding = false
        isVerticalScrollBarEnabled = false
        isHorizontalScrollBarEnabled = false
        isNestedScrollingEnabled = false
        isFocusable = false
        overScrollMode = OVER_SCROLL_NEVER
        while (owner.childCount > 0) {
            val child = owner.getChildAt(0)
            owner.removeViewAt(0)
            content.addView(child)
        }
        addView(content, LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))
    }

    fun resize(row: InputPlan.Row, scale: Float) {
        val dx = row.limit(0, scale)
        val dy = row.limit(1, scale)
        // A deferred offset must also respect a range that collapsed and
        // expanded again before the next layout.
        pendingX = pendingX?.coerceIn(0, dx)
        pendingY = pendingY?.coerceIn(0, dy)
        if (dx != rangeX || dy != rangeY) {
            rangeX = dx
            rangeY = dy
            requestLayout()
        }
        val frame = CssFrame(row.clientLeft, row.clientTop, row.clientWidth, row.clientHeight)
        if (viewportFrame != frame) {
            viewportFrame = frame
            content.requestLayout()
            owner.placeViewport(this, frame)
        }
    }

    override fun onMeasure(widthSpec: Int, heightSpec: Int) {
        super.onMeasure(widthSpec, heightSpec)
        // The two snapped edges can differ by a pixel from round(width).
        contentWidth = measuredWidth + rangeX
        contentHeight = measuredHeight + rangeY
        content.measure(MeasureSpec.makeMeasureSpec(contentWidth, MeasureSpec.EXACTLY),
            MeasureSpec.makeMeasureSpec(contentHeight, MeasureSpec.EXACTLY))
    }

    override fun onLayout(changed: Boolean, left: Int, top: Int, right: Int, bottom: Int) {
        super.onLayout(changed, left, top, right, bottom)
        content.layout(0, 0, contentWidth, contentHeight)
        if (pendingX != null || pendingY != null) {
            scrollTo(pendingX ?: scrollX, pendingY ?: scrollY)
            cancelPending()
        }
    }

    fun cancelPending() {
        pendingX = null
        pendingY = null
    }

    fun requestOffset(x: Int, y: Int) {
        if (!isLaidOut || isLayoutRequested) {
            pendingX = x
            pendingY = y
        }
        scrollTo(x, y)
    }

    // A retired document must release its mounted children, not move them
    // back to a live owner as we do for an overflow style change.
    fun discard() {
        check(!isAttachedToWindow)
        if (parent === owner) owner.removeView(this)
        content.removeAllViews()
    }

    fun detach() {
        owner.removeView(this)
        while (content.childCount > 0) {
            val child = content.getChildAt(0)
            content.removeViewAt(0)
            owner.addView(child)
        }
    }

    // The surface resolves nested axes, directed pans and cancellation. A
    // second ScrollView recognizer would also synthesize a click or a fling.
    override fun onInterceptTouchEvent(event: MotionEvent) = false
    override fun onTouchEvent(event: MotionEvent) = false
}
