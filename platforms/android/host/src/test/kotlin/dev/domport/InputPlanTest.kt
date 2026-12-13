package dev.domport

import dev.domport.InputPlan.Row.PanRoute
import java.nio.ByteBuffer
import java.nio.ByteOrder
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Test

class InputPlanTest {
    private fun record(x: Float, y: Float): ByteArray {
        val bytes = ByteBuffer.allocate(128).order(ByteOrder.LITTLE_ENDIAN)
        bytes.put("DPS2".toByteArray()).putInt(1)
        for (value in listOf(1L, 2L, 3L, 4L, 9L, 0L)) bytes.putLong(value)
        bytes.putInt(63).putInt(31)
        for (value in floatArrayOf(3f, 4f, 80f, 62f, 120f, 100f, -2f, -3f, 4f, 5f,
            -10f, -9f, 15f, 18f, x, y)) bytes.putFloat(value)
        return bytes.array()
    }

    @Test
    fun shortPanelsKeepContainmentWithoutAViewport() {
        fun row(flags: Int, extent: Float = 60f) = InputPlan.Row(
            2, 0, flags, 31, floatArrayOf(0f, 0f, 60f, 60f, extent, extent)
        )
        val short = row(15 or 1024)
        assertEquals(0, short.limit(1, 2f))
        assertEquals(PanRoute.CONTAIN, short.route(1, -7f, 0, 2f))
        assertEquals(PanRoute.CHAIN, short.route(0, -7f, 0, 2f))
        assertEquals(PanRoute.OUTSIDE, row(512).route(0, 1f, 0, 2f))
        assertEquals(PanRoute.CONTAIN, row(2 or 1024, 140f).route(1, -7f, 0, 2f))
        val wide = row(15 or 512, 140f)
        assertEquals(PanRoute.SCROLL, wide.route(0, -7f, 0, 2f))
        assertEquals(PanRoute.CONTAIN, wide.route(0, 7f, 0, 2f))
        assertEquals(PanRoute.SCROLL, wide.route(0, -7f, 80, 2f))
        assertEquals(PanRoute.CONTAIN, wide.route(0, -7f, 160, 2f))
        assertEquals(PanRoute.SCROLL, wide.route(1, 7f, 160, 2f))
        assertEquals(PanRoute.CHAIN, wide.route(1, -7f, 160, 2f))
    }

    @Test
    fun asymmetricInsetsDoNotChangeTheLogicalRange() {
        val row = InputPlan.decode(record(10f, 6f)).rows.getValue(9L)
        assertEquals(10f, row.clientLeft)
        assertEquals(6f, row.clientTop)
        assertEquals(80f, row.clientWidth)
        assertEquals(62f, row.clientHeight)
        assertEquals(9, row.offset(0, 3f))
        assertEquals(12, row.offset(1, 3f))
        assertEquals(120, row.limit(0, 3f))
        assertEquals(114, row.limit(1, 3f))
    }

    @Test
    fun badInsetsAndPartialPlansAreRejected() {
        for (bytes in listOf(record(-1f, 6f), record(10f, -1f), record(10f, Float.NaN),
            record(10f, 6f).copyOf(120), record(10f, 6f).also { it[3] = '1'.code.toByte() })) {
            assertThrows(IllegalArgumentException::class.java) { InputPlan.decode(bytes) }
        }
    }
}
