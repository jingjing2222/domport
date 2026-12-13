package dev.domport.example

import android.content.Context
import android.view.View
import android.widget.ScrollView
import dev.domport.DomportView
import java.nio.ByteBuffer
import java.nio.ByteOrder
import org.json.JSONArray
import org.json.JSONObject

/** Exercise explicit DPM1 SCROLL on the Android UI thread. The CSS values
 * describe fractions of a physical pixel on any emulator density. */
internal fun scrollGeometry(context: Context): JSONArray {
    val surface = DomportView(context)
    val scale = surface.resources.displayMetrics.density
    surface.commitGeneration(13, 1)
    fun batch(base: Long, ops: Int) = ByteBuffer.allocate(512).order(ByteOrder.LITTLE_ENDIAN)
        .putInt(0x314d5044).putInt(ops).putLong(13).putLong(1).putLong(base).putLong(base + 1)
    fun ByteBuffer.frame(x: Float, y: Float, w: Float, h: Float) =
        put(1).putFloat(x / scale).putFloat(y / scale).putFloat(w / scale).putFloat(h / scale)
    fun ByteBuffer.insert(id: Long, parent: Long) = put(2).putLong(id).putLong(parent).putInt(0)
    val samples = JSONArray()
    fun snapshot(packet: ByteBuffer) {
        packet.flip()
        surface.applyBatch(packet)
        val spec = View.MeasureSpec.makeMeasureSpec(480, View.MeasureSpec.EXACTLY)
        surface.measure(spec, spec)
        surface.layout(0, 0, 480, 480)
        val scroller = surface.nativeView(2) as ScrollView
        val content = checkNotNull(surface.nativeView(3))
        val nested = checkNotNull(surface.nativeView(4))
        check(content.parent === scroller && nested.parent === content)
        fun bounds(view: View) = JSONArray(listOf(view.left, view.top, view.width, view.height))
        scroller.scrollTo(0, 10000)
        samples.put(JSONObject().put("viewport", bounds(scroller)).put("content", bounds(content))
            .put("nested", bounds(nested)).put("range", scroller.scrollY))
    }
    snapshot(batch(0, 6)
        .put(1).putLong(2).put(6).frame(8.25f, 7.25f, 160f, 100f).insert(2, 1)
        .put(1).putLong(3).put(1).frame(12.375f, 11.375f, 114.75f, 360.75f).insert(3, 2)
        .put(1).putLong(4).put(1).frame(4.75f, 5.75f, 25.25f, 30.25f).insert(4, 3))
    // Change only the fractional viewport origin. Its snapped rectangle is unchanged.
    snapshot(batch(1, 1).put(3).putLong(2).frame(8f, 7f, 160f, 100f))
    snapshot(batch(2, 1).put(3).putLong(3).frame(6f, 9f, 140f, 220f))
    snapshot(batch(3, 1).put(3).putLong(3).frame(-4f, -7f, 160f, 140f))
    surface.dispose()
    return samples
}
