package dev.domport

import android.app.Activity
import android.view.View
import android.view.ViewGroup
import java.nio.ByteBuffer
import java.nio.ByteOrder
import org.json.JSONArray
import org.json.JSONObject

/** Test-only host code compiled with the Android IME probe. Exercise actual
 * view ownership across document transitions before driving the keyboard. */
object EditorViewportProbe {
    private fun mount(h: DomportView, kind: ViewKind = ViewKind.EDITOR): View {
        val frame = CssFrame(0f, 0f, 40f, 30f)
        h.applyBatch(Batch(h.surfaceId, h.generation, 0, 1, listOf(
            Op.Create(2, kind, Props(frame, null, null)), Op.Insert(2, 1, 0, false)
        )), emptyMap())
        position(h, 0, 0)
        return checkNotNull(h.nativeView(2))
    }

    private fun position(h: DomportView, x: Int, y: Int, range: Int = 0) {
        val scale = h.resources.displayMetrics.density
        val input = ByteBuffer.allocate(40 + 88).order(ByteOrder.LITTLE_ENDIAN)
        input.putInt(0x32535044).putInt(1)
            .putLong(h.surfaceId).putLong(h.generation).putLong(h.revision).putLong(0)
            .putLong(1).putLong(0).putInt(3).putInt(31)
        val values = floatArrayOf(x / scale, y / scale, 100f, 100f,
            100f + range / scale, 100f + range / scale)
        repeat(16) { input.putFloat(values.getOrElse(it) { 0f }) }
        h.installInput(InputPlan.decode(input.array()))
    }

    // Two plans can arrive during one turn before Android lays out the
    // first content size. The later plan can replace a queued offset with zero.
    private fun queued(h: DomportView, wrapper: NativeViewport, reset: Boolean): JSONArray {
        check(!wrapper.isLaidOut)
        position(h, 7, 9, 20)
        check(wrapper.scrollX == 0 && wrapper.scrollY == 0)
        if (reset) position(h, 0, 0, 20)
        check(h.getChildAt(0) === wrapper)
        val spec = View.MeasureSpec.makeMeasureSpec(100, View.MeasureSpec.EXACTLY)
        wrapper.measure(spec, spec)
        wrapper.layout(0, 0, 100, 100)
        check(wrapper.content.width == 120 && wrapper.content.height == 120)
        return JSONArray().put(wrapper.scrollX).put(wrapper.scrollY)
    }

    private fun gone(view: View) = view.parent == null && !view.isAttachedToWindow

    fun run(activity: Activity): JSONArray {
        val records = JSONArray()
        for (mode in listOf("restore", "replace", "dispose", "static")) {
            val h = DomportView(activity)
            h.descendantFocusability = ViewGroup.FOCUS_BLOCK_DESCENDANTS
            activity.addContentView(h, ViewGroup.LayoutParams(256, 256))
            try {
                val port = NativeRuntime()
                h.attach(port)
                h.commitGeneration(port.id, 1)
                if (mode == "static") {
                    val box = mount(h, ViewKind.BOX)
                    check(box.parent === h) { "empty non-editor wrapper" }
                    h.dispose()
                    check(gone(box)) { "static child retained" }
                    records.put(JSONObject().put("mode", mode).put("released", gone(box)))
                    continue
                }
                val editor = mount(h)
                val plane = checkNotNull(editor.parent as? View) { "missing editor plane" }
                val wrapper = checkNotNull(plane.parent as? NativeViewport) { "missing editor viewport" }
                check(wrapper.parent === h && editor.isAttachedToWindow)
                val offset = queued(h, wrapper, mode != "restore")
                val events = StringBuilder()
                editor.addOnAttachStateChangeListener(object : View.OnAttachStateChangeListener {
                    override fun onViewAttachedToWindow(view: View) { events.append('A') }
                    override fun onViewDetachedFromWindow(view: View) { events.append('D') }
                })
                h.commitGeneration(port.id, 2, 1, 0)
                check(events.toString() == "D" && editor.parent === plane &&
                    plane.parent === wrapper && gone(wrapper)) { "parked editor lost" }
                if (mode == "restore") {
                    h.commitGeneration(port.id, 3, 0, 1)
                    check(h.nativeView(2) === editor && editor.parent === plane &&
                        plane.parent === wrapper && wrapper.parent === h &&
                        editor.isAttachedToWindow && events.toString() == "DA") { "editor restore" }
                    h.dispose()
                } else {
                    val second = mount(h)
                    check(second !== editor && second.isAttachedToWindow)
                    if (mode == "replace") {
                        val parent = second.parent
                        h.commitGeneration(port.id, 3, 2, 0)
                        check(gone(editor) && second.parent === parent && !second.isAttachedToWindow) {
                            "history eviction"
                        }
                    }
                    h.dispose()
                    check(gone(second)) { "replacement retained" }
                }
                check(h.childCount == 0 && gone(editor)) { "retired editor retained" }
                records.put(JSONObject().put("mode", mode).put("events", events.toString()).put("offset", offset)
                    .put("released", gone(editor)))
            } finally {
                h.dispose()
                (h.parent as? ViewGroup)?.removeView(h)
            }
        }
        return records
    }
}
