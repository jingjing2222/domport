package dev.domport.bench

import android.view.MotionEvent

// Android's input command emits one contact. Keep the transient pointer and
// clock values in the Activity. The saved diagnostic contains counts only.
internal class TapSequence {
    private enum class State { IDLE, ARMED, HELD, RELEASED, INVALID }
    private var state = State.IDLE
    private var contact = -1L
    private var pointer = -1
    private var lastNs = -1L
    var down = 0
        private set
    var up = 0
        private set
    var cancel = 0
        private set
    val requested get() = lastNs >= 0
    val complete get() = state == State.RELEASED

    fun arm(earliestNs: Long) {
        check(state == State.IDLE && earliestNs >= 0)
        lastNs = earliestNs
        state = State.ARMED
    }

    fun observe(action: Int, downMs: Long, eventNs: Long, pointers: Int, id: Int): Boolean {
        if (requested) when (action) {
            MotionEvent.ACTION_DOWN -> down = minOf(2, down + 1)
            MotionEvent.ACTION_UP -> up = minOf(2, up + 1)
            MotionEvent.ACTION_CANCEL -> cancel = minOf(2, cancel + 1)
        }
        val valid = pointers == 1 && id >= 0 && eventNs >= lastNs && downMs <= eventNs / 1_000_000L
        state = when {
            !valid -> State.INVALID
            state == State.ARMED && action == MotionEvent.ACTION_DOWN && downMs >= lastNs / 1_000_000L -> {
                contact = downMs
                pointer = id
                State.HELD
            }
            state != State.HELD || downMs != contact || id != pointer -> State.INVALID
            action == MotionEvent.ACTION_MOVE -> State.HELD
            action == MotionEvent.ACTION_UP -> State.RELEASED
            else -> State.INVALID
        }
        if (state == State.INVALID) return false
        lastNs = eventNs
        return true
    }
}
