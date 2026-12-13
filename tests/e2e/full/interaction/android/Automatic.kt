package dev.domport.example

import android.os.Bundle
import android.os.SystemClock
import android.view.InputDevice
import android.view.MotionEvent
import android.view.accessibility.AccessibilityNodeInfo as Info
import android.widget.Button
import android.widget.EditText
import dev.domport.ScrollObservation

// Exercise only this test application's own view. Never inject a system
// gesture, change an accessibility service or answer a human prompt.
internal class Automatic(private val app: Interaction) {
    private val host get() = app.host
    private var scroll = 0
    private var feedback = false

    private fun ready(phase: String): Boolean {
        if (app.closed || app.phase != phase || host.generation != app.expectedGeneration) return false
        if (!host.isAttachedToWindow || !host.hasWindowFocus()) {
            app.stop("lost-focus")
            return false
        }
        return true
    }

    fun onScroll(event: ScrollObservation) {
        if (scroll == 0 && event.phase == "plan") {
            scroll = 1
            host.postDelayed({
                gesture(145, 103, 54, 170) { gesture(145, 214, 135, 130) {} }
            }, 250)
        } else if (scroll == 1 && event.viewId == 5L && event.phase == "processedEnd") {
            scroll = 2
            host.post {
                gesture(85, 170) { gesture(85, 170) { gesture(120, 264) {} } }
            }
        } else if (scroll == 2 && event.viewId == 5L && event.phase == "script") {
            scroll = 3
            // Give the nested script scroll a fixed lead-in on the real
            // animation clock. Do not retry the measured flick or discard
            // slow callbacks when the device is busy.
            val start = SystemClock.uptimeMillis()
            var frames = 0
            fun settle() {
                if (!ready("scroll")) return
                frames++
                if (frames < 8 || SystemClock.uptimeMillis() - start < 150) {
                    host.postOnAnimation { settle() }
                } else {
                    gesture(145, 396, 245, 105) {}
                }
            }
            host.postOnAnimation { settle() }
        }
    }

    private fun gesture(x: Int, from: Int, to: Int = from, duration: Int = 48, next: () -> Unit) {
        if (!ready("scroll")) return
        val density = host.resources.displayMetrics.density
        if (x * density >= host.width || maxOf(from, to) * density >= host.height) return app.stop("gesture-bounds")
        val down = SystemClock.uptimeMillis()
        fun send(action: Int, now: Long, y: Float) {
            val event = MotionEvent.obtain(down, now, action, x * density, y * density, 0)
            event.source = InputDevice.SOURCE_TOUCHSCREEN
            try {
                if (!host.dispatchTouchEvent(event)) app.stop("gesture-rejected")
            } finally { event.recycle() }
        }
        // This is a synthetic input trace. Replay every point even if
        // a busy main looper delivers a callback late. Never inject future
        // events. Scroll frames and JS work retain their real device clocks.
        var offset = 9
        var samples = 0
        var maxDelay = 0L
        fun move() {
            if (!ready("scroll")) return
            val elapsed = SystemClock.uptimeMillis() - down
            while (offset < duration && offset <= elapsed) {
                val y = from + (to - from) * (offset.toFloat() / duration)
                send(MotionEvent.ACTION_MOVE, down + offset, y)
                maxDelay = maxOf(maxDelay, elapsed - offset)
                samples++
                offset += 9
            }
            if (elapsed < duration) {
                host.postDelayed({ move() }, minOf(offset, duration) - elapsed)
            } else {
                send(MotionEvent.ACTION_UP, down + duration, to.toFloat())
                app.record("generated-gesture", data("x" to x, "from" to from, "to" to to,
                    "duration" to duration, "samples" to samples, "maxDelayMs" to maxOf(maxDelay, elapsed - duration)))
                host.postDelayed({ if (ready("scroll")) next() }, 100)
            }
        }
        send(MotionEvent.ACTION_DOWN, down, from.toFloat())
        host.postDelayed({ move() }, offset.toLong())
    }

    fun onFeedback() {
        if (feedback) return
        val button = host.nativeView(2) as? Button ?: return
        if (button.text.toString() != "Check extensions") return
        feedback = true
        host.post {
            if (ready("feedback") && !button.performClick()) app.stop("feedback-action")
        }
    }

    fun onReader(stage: Int, editor: Int, button: Int) {
        host.post {
            if (!ready("reader")) return@post
            val provider = host.accessibilityNodeProvider ?: return@post app.stop("no-provider")
            fun act(node: Int, action: Int, args: Bundle? = null): Boolean {
                if (node >= 0 && provider.performAction(node, action, args)) return true
                app.stop("reader-action")
                return false
            }
            fun awaitEdit(typing: Boolean, attempts: Int) {
                if (!ready("reader")) return
                val field = host.nativeView(4) as? EditText
                // ACTION_SET_TEXT updates EditText synchronously, before the
                // document thread commits the new value to its virtual node.
                // A click in that gap can still read the empty DOM value.
                val committed = if (!typing) true else {
                    val info = provider.createAccessibilityNodeInfo(editor)
                    try { info?.text?.toString() == "7" } finally {
                        @Suppress("DEPRECATION")
                        info?.recycle()
                    }
                }
                if (field == null || !field.isFocused || !committed || (typing && field.text.toString() != "7")) {
                    if (attempts == 0) app.stop("reader-timeout")
                    else host.postDelayed({ awaitEdit(typing, attempts - 1) }, 25)
                    return
                }
                if (typing) {
                    if (act(button, Info.ACTION_ACCESSIBILITY_FOCUS)) act(button, Info.ACTION_CLICK)
                } else {
                    val args = Bundle().apply { putCharSequence(Info.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, "7") }
                    if (act(editor, Info.ACTION_SET_TEXT, args)) awaitEdit(true, 120)
                }
            }
            when (stage) {
                1 -> if (act(editor, Info.ACTION_ACCESSIBILITY_FOCUS) && act(editor, Info.ACTION_CLICK)) {
                    awaitEdit(false, 120)
                }
                2 -> act(button, Info.ACTION_CLICK)
                3 -> app.stop("automated")
            }
        }
    }
}
