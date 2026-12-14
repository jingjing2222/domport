package dev.domport

import android.graphics.Color
import android.graphics.Rect
import android.view.View
import android.widget.TextView

/** Compiled only for the activation test. Exercise the actual presentation
 * predicate with the mounted tree and with just native loading UI visible. */
fun rejectSplash(host: DomportView): Boolean {
    val probe = BodyPresentation()
    check(probe.hasContent(host))
    val original = (0 until host.childCount).map { host.getChildAt(it) to host.getChildAt(it).alpha }
    val label = TextView(host.context).apply {
        text = "Loading"
        setTextColor(Color.BLACK)
        setBackgroundColor(Color.WHITE)
    }
    host.addView(label)
    val rejected = try {
        original.forEach { (view, _) -> view.alpha = 0f }
        label.measure(View.MeasureSpec.makeMeasureSpec(200, View.MeasureSpec.EXACTLY),
            View.MeasureSpec.makeMeasureSpec(80, View.MeasureSpec.EXACTLY))
        label.layout(0, 0, 200, 80)
        check(label.isShown && label.getGlobalVisibleRect(Rect()))
        !probe.hasContent(host)
    } finally {
        host.removeView(label)
        original.forEach { (view, alpha) -> view.alpha = alpha }
    }
    check(probe.hasContent(host))
    return rejected
}
