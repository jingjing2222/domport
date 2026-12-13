package dev.domport

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class PanSpaceTest {
    @Test
    fun aRotatedAncestorMapsHorizontalTravelIntoScaledVerticalContent() {
        val child = PanSpace.identity.under(1.0, 0.0, 0.0, 2.0)!!
        val local = child.under(0.0, -1.0, 1.0, 0.0)!!
        assertEquals(1, local.dominant(56f, 4f))
        assertEquals(4f, local.component(0, 56f, 4f))
        assertEquals(-28f, local.component(1, 56f, 4f))
        assertEquals(28f, local.component(1, -56f, -4f))
        assertEquals(-600f, local.velocity(1, 1200f, 0f, 1000f))
        assertEquals(1000f, local.velocity(1, -5000f, 0f, 1000f))
    }

    @Test
    fun anObliqueDragCanChangeTheDominantAxisForTheNextCandidate() {
        val local = PanSpace.identity.under(-4.0, 0.0, 0.0, 0.5)!!
        assertEquals(0, PanSpace.identity.dominant(60f, 13f))
        assertEquals(1, local.dominant(60f, 13f))
        assertEquals(-15f, local.component(0, 60f, 13f))
        assertEquals(26f, local.component(1, 60f, 13f))
        assertEquals(-1000f, local.velocity(1, 0f, -800f, 1000f))
        val shear = PanSpace.identity.under(1.0, 2.0, 0.0, 1.0)!!
        assertEquals(7f, shear.component(0, 13f, 3f))
        assertEquals(3f, shear.component(1, 13f, 3f))
    }

    @Test
    fun aCollapsedOrNonFiniteAncestorHasNoPanSpace() {
        assertNull(PanSpace.identity.under(1.0, 2.0, 2.0, 4.0))
        assertNull(PanSpace.identity.under(0.0, 0.0, 0.0, 1.0))
        assertNull(PanSpace.identity.under(Double.NaN, 0.0, 0.0, 1.0))
    }
}
