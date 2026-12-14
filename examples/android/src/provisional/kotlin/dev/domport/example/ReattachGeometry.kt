package dev.domport.example

import android.app.Activity
import android.view.View
import android.view.ViewGroup
import android.view.ViewTreeObserver
import dev.domport.DomportView
import dev.domport.NativeBox
import dev.domport.NativeViewProvider
import java.nio.ByteBuffer
import java.nio.ByteOrder
import org.json.JSONObject

// A retained subtree can move to a different child slot without changing
// any CSS bounds. Observe real traversals, without calling measure or layout.
internal fun reattachGeometry(activity: Activity, complete: (JSONObject) -> Unit) {
    val surface = DomportView(activity)
    val leaf = object : NativeBox(activity) {
        var measures = 0
        override fun onMeasure(widthSpec: Int, heightSpec: Int) {
            measures++
            super.onMeasure(widthSpec, heightSpec)
        }
    }
    surface.viewProvider = NativeViewProvider { _, id -> if (id == 4L) leaf else null }
    fun nextDraw(block: () -> Unit) {
        surface.viewTreeObserver.addOnPreDrawListener(object : ViewTreeObserver.OnPreDrawListener {
            override fun onPreDraw(): Boolean {
                surface.viewTreeObserver.removeOnPreDrawListener(this)
                surface.post(block)
                return true
            }
        })
    }
    fun packet(base: Long, count: Int) = ByteBuffer.allocate(256).order(ByteOrder.LITTLE_ENDIAN)
        .putInt(0x314d5044).putInt(count).putLong(13).putLong(1).putLong(base).putLong(base + 1)
    fun bounds(): List<Int> {
        val xy = IntArray(2)
        leaf.getLocationInWindow(xy)
        return listOf(xy[0], xy[1], leaf.width, leaf.height)
    }
    surface.commitGeneration(13, 1)
    val scale = surface.resources.displayMetrics.density
    val side = 80f / scale
    val create = packet(0, 8)
    for (id in 2L..5L) {
        val parent = if (id == 5L) 1L else id - 1
        val x = if (id == 4L) 0.375f / scale else 0f
        create.put(1).putLong(id).put(1).put(1).putFloat(x).putFloat(0f).putFloat(side).putFloat(side)
            .put(2).putLong(id).putLong(parent).putInt(0)
    }
    create.flip()
    surface.applyBatch(create)
    activity.addContentView(surface, ViewGroup.LayoutParams(256, 256))
    nextDraw {
        val before = bounds()
        val branch = checkNotNull(surface.nativeView(2))
        val result = JSONObject()
            .put("first", leaf.isAttachedToWindow && leaf.isLaidOut && leaf.width > 0 && leaf.height > 0)
            .put("from", surface.indexOfChild(branch))
        var detaches = 0
        leaf.addOnAttachStateChangeListener(object : View.OnAttachStateChangeListener {
            override fun onViewAttachedToWindow(v: View) = Unit
            override fun onViewDetachedFromWindow(v: View) { detaches++ }
        })
        val move = packet(1, 1).put(4).putLong(2).putLong(1).putInt(0)
        move.flip()
        surface.applyBatch(move)
        nextDraw {
            result.put("to", surface.indexOfChild(branch)).put("detaches", detaches)
                .put("same", surface.nativeView(4) === leaf && before == bounds())
                .put("attached", leaf.isAttachedToWindow).put("laidOut", leaf.isLaidOut)
            val measured = leaf.measures
            surface.requestLayout()
            nextDraw {
                result.put("unchangedMeasures", leaf.measures - measured)
                // Parent and middle box stay on the same pixel. The leaf's
                // accumulated left edge crosses the half-pixel boundary.
                result.put("beforeShift", leaf.left)
                val shift = packet(2, 1).put(3).putLong(2).put(1)
                    .putFloat(0.25f / scale).putFloat(0f).putFloat(side).putFloat(side)
                shift.flip()
                surface.applyBatch(shift)
                nextDraw {
                    result.put("afterShift", leaf.left).put("branchLeft", branch.left)
                    (surface.parent as ViewGroup).removeView(surface)
                    surface.dispose()
                    complete(result)
                }
            }
        }
    }
}
