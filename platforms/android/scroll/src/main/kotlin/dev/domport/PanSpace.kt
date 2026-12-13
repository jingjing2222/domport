package dev.domport

import kotlin.math.abs

/** The inverse linear transform from host pixels to one candidate's local
 * pixels. Positions and scroll offsets translate both ends of a displacement
 * equally. Only the two basis vectors affect drag distance and velocity. */
internal class PanSpace private constructor(
    private val xx: Double, private val xy: Double,
    private val yx: Double, private val yy: Double,
) {
    companion object {
        val identity = PanSpace(1.0, 0.0, 0.0, 1.0)
    }

    /** Walk from the candidate to the host. The inverse of each successive
     * ancestor must run before the inverses already accumulated here. */
    fun under(a: Double, c: Double, b: Double, d: Double): PanSpace? {
        val det = a * d - b * c
        if (!det.isFinite() || det == 0.0) return null
        val next = PanSpace((xx * d - xy * b) / det, (xy * a - xx * c) / det,
            (yx * d - yy * b) / det, (yy * a - yx * c) / det)
        return next.takeIf { it.xx.isFinite() && it.xy.isFinite() && it.yx.isFinite() && it.yy.isFinite() }
    }

    fun component(axis: Int, dx: Float, dy: Float): Float =
        (if (axis == 0) xx * dx + xy * dy else yx * dx + yy * dy).toFloat()

    fun dominant(dx: Float, dy: Float) =
        if (abs(component(0, dx, dy)) > abs(component(1, dx, dy))) 0 else 1

    fun velocity(axis: Int, dx: Float, dy: Float, maximum: Float): Float =
        component(axis, dx, dy).coerceIn(-maximum, maximum)
}
