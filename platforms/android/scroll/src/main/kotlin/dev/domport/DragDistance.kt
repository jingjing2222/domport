package dev.domport

import kotlin.math.roundToInt

/** Fractional physical pixels belong to the current pan, across MOVE and
 * the last UP sample. Clamping discards displacement beyond either edge. */
internal class DragDistance {
    private var remainder = 0.0

    fun reset() { remainder = 0.0 }

    fun advance(position: Int, delta: Float, limit: Int): Int {
        val next = (position.toDouble() + remainder + delta).coerceIn(0.0, limit.toDouble())
        val pixel = next.roundToInt()
        remainder = next - pixel
        return pixel
    }
}
