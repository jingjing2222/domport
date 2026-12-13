package dev.domport

import org.junit.Assert.assertEquals
import org.junit.Test

class CssLineMetricsTest {
    private val density = 2.8125f
    private val scale = 8f
    private fun pixels(strut: Float, primary: Float, measured: Int): Float =
        CssLineMetrics.side(strut, primary, measured, scale, density) * density / scale

    @Test
    fun regionalGlyphsUseTheGenericLineStrutAtFractionalDensity() {
        // Ascender and descender are independently rounded at device scale.
        val small = pixels(118.75f, 135.25f, 136) + pixels(31.25f, 35.5f, 36)
        val large = pixels(237.5f, 270.5f, 271) + pixels(62.5f, 71f, 71)
        assertEquals(53f, small, 0.001f)
        assertEquals(105f, large, 0.001f)
    }

    @Test
    fun aTallerFallbackExtendsOnlyTheSideItNeeds() {
        assertEquals(49f, pixels(118.75f, 135.25f, 140), 0.001f)
        assertEquals(11f, pixels(31.25f, 35.5f, 35), 0.001f)
        assertEquals(42f, pixels(118.75f, 106.25f, 109), 0.001f)
        assertEquals(17f, pixels(31.25f, 31.25f, 48), 0.001f)
        assertEquals(1f, pixels(0.25f, 0.25f, 1), 0.001f)
    }
}
