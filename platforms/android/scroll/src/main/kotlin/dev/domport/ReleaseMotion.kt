package dev.domport

import kotlin.math.abs

/** Local pixel displacement measured against MotionEvent uptime. */
internal class ReleaseMotion {
    private var previousDistance = 0f
    private var previousDuration = 0L

    fun reset() {
        previousDistance = 0f
        previousDuration = 0L
    }

    fun move(delta: Float, duration: Long) {
        previousDistance = delta
        previousDuration = duration
    }

    fun velocity(tracked: Float, delta: Float, gap: Long, slop: Int, minimum: Int, maximum: Float): Float {
        if (abs(tracked) >= minimum) return tracked
        if (gap !in 1..150 || !delta.isFinite()) return 0f
        // A coalesced UP can carry an entire move. A smaller tail only
        // continues a recent drag when both samples still move together.
        val speed = when {
            abs(delta) > slop -> 1000f * delta / gap
            previousDuration in 1L..(100L - gap) && 1000f * abs(delta) >= minimum * gap &&
                previousDistance.isFinite() && abs(previousDistance) > slop && previousDistance * delta > 0f ->
                1000f * (previousDistance + delta) / (previousDuration + gap)
            else -> 0f
        }
        return speed.coerceIn(-maximum, maximum)
    }
}
