package dev.domport

import android.view.MotionEvent
import android.view.ViewGroup
import android.widget.ScrollView
import kotlin.math.roundToInt

/** ScrollView requires a single child. Keep CSS children on an absolute
 * content plane and preserve all mounted view identities when overflow
 * changes. Gestures are arbitrated once, at the surface, before scrolling. */
internal class NativeViewport(val node: Long, val owner: NativeBox) : ScrollView(owner.context) {
    val content = NativeBox(owner.context)
    private var contentWidth = 0
    private var contentHeight = 0
    private var pendingX: Int? = null
    private var pendingY: Int? = null
    private var clientWidth = -1f
    private var clientHeight = -1f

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
        val width = (row.clientWidth * scale).roundToInt() + row.limit(0, scale)
        val height = (row.clientHeight * scale).roundToInt() + row.limit(1, scale)
        if (width != contentWidth || height != contentHeight) {
            contentWidth = width
            contentHeight = height
            requestLayout()
        }
        if (clientWidth != row.clientWidth || clientHeight != row.clientHeight) {
            clientWidth = row.clientWidth
            clientHeight = row.clientHeight
            owner.placeViewport(this, clientWidth, clientHeight)
        }
    }

    override fun onMeasure(widthSpec: Int, heightSpec: Int) {
        super.onMeasure(widthSpec, heightSpec)
        content.measure(MeasureSpec.makeMeasureSpec(contentWidth, MeasureSpec.EXACTLY),
            MeasureSpec.makeMeasureSpec(contentHeight, MeasureSpec.EXACTLY))
    }

    override fun onLayout(changed: Boolean, left: Int, top: Int, right: Int, bottom: Int) {
        super.onLayout(changed, left, top, right, bottom)
        content.layout(0, 0, contentWidth, contentHeight)
        if (pendingX != null || pendingY != null) {
            scrollTo(pendingX ?: scrollX, pendingY ?: scrollY)
            pendingX = null
            pendingY = null
        }
    }

    fun requestOffset(x: Int, y: Int) {
        if (!isLaidOut || isLayoutRequested) {
            pendingX = x
            pendingY = y
        }
        scrollTo(x, y)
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
