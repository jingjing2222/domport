package dev.domport

import java.nio.ByteBuffer
import java.nio.ByteOrder
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

internal object ScrollNative {
    @JvmStatic external fun enable(handle: Long, generation: Long): Int
    @JvmStatic external fun pointer(handle: Long, surface: Long, generation: Long, revision: Long, view: Long,
        x: Float, y: Float, time: Long, pointer: Int, phase: Int, device: Int, buttons: Int,
        pressure: Float, width: Float, height: Float): Int
    @JvmStatic external fun position(handle: Long, surface: Long, generation: Long, revision: Long, view: Long,
        x: Float, y: Float, time: Long, sequence: Long, finished: Boolean): Int
    @JvmStatic external fun plan(handle: Long, generation: Long, status: IntArray): ByteArray?
}

internal data class NativePointer(val hit: NativeTap, val pointer: Int, val phase: Int,
    val device: Int, val buttons: Int, val pressure: Float, val width: Float, val height: Float)

internal data class NativePosition(val position: NativeTap, val sequence: Long, val finished: Boolean)

/** Main and document thread timestamps use the same monotonic clock. */
data class ScrollObservation(val phase: String, val viewId: Long, val sequence: Long,
    val monotonicNs: Long, val durationNs: Long, val x: Float, val y: Float)

internal class InputPlan private constructor(val surface: Long, val generation: Long,
    val revision: Long, val through: Long, val rows: Map<Long, Row>) {

    class Row(val view: Long, val owner: Long, val flags: Int, val action: Int, private val data: FloatArray) {
        val clientWidth get() = data[2]
        val clientHeight get() = data[3]
        val clientLeft get() = data[14]
        val clientTop get() = data[15]
        val pinned get() = flags and 384 != 0
        val skipHit get() = flags and 64 != 0
        fun offset(axis: Int, density: Float): Int = (data[axis] * density).roundToInt()
        fun limit(axis: Int, density: Float): Int {
            if (flags and (1 shl axis) == 0) return 0
            return (max(0f, data[4 + axis] - data[2 + axis]) * density).roundToInt()
        }
        enum class PanRoute { OUTSIDE, CHAIN, CONTAIN, SCROLL }
        fun route(axis: Int, delta: Float, offset: Int, density: Float): PanRoute {
            if (flags and (1 shl axis) == 0) return PanRoute.OUTSIDE
            val limit = limit(axis, density)
            val hasRoom = limit > 0 && (if (delta < 0) offset < limit else offset > 0)
            if (flags and (4 shl axis) != 0 && hasRoom) return PanRoute.SCROLL
            // The range may be zero even though overflow created a boundary.
            return if (flags and (512 shl axis) != 0) PanRoute.CONTAIN else PanRoute.CHAIN
        }
        fun correction(axis: Int, offsetPx: Int, density: Float): Float {
            if (flags and 256 != 0) return offsetPx.toFloat()
            val delta = offsetPx / density
            val shift = max(delta + data[10 + axis], min(0f, delta + data[12 + axis]))
            return shift.coerceIn(data[6 + axis], data[8 + axis]) * density
        }
    }

    companion object {
        fun decode(bytes: ByteArray): InputPlan {
            val buffer = ByteBuffer.wrap(bytes).order(ByteOrder.LITTLE_ENDIAN)
            require(bytes.size >= 40 && buffer.int == 0x32535044)
            val count = buffer.int
            val surface = buffer.long
            val generation = buffer.long
            val revision = buffer.long
            val through = buffer.long
            require(surface > 0 && generation > 0 && revision > 0 && through >= 0)
            require(buffer.remaining().toLong() == count * 88L)
            val rows = mutableMapOf<Long, Row>()
            repeat(count) {
                val view = buffer.long
                val owner = buffer.long
                val flags = buffer.int
                val action = buffer.int
                val data = FloatArray(16) { buffer.float }
                val row = Row(view, owner, flags, action, data)
                require(view > 0 && owner >= 0 && owner != view && row.pinned == (owner != 0L))
                require(flags in 0..2047 && action in 0..31 && data.all(Float::isFinite))
                require((0..5).all { data[it] >= 0f } && data[6] <= data[8] && data[7] <= data[9])
                require(row.clientLeft >= 0f && row.clientTop >= 0f)
                require(rows.put(view, row) == null)
            }
            return InputPlan(surface, generation, revision, through, rows)
        }
    }
}
