package dev.domport

import org.junit.Assert.assertEquals
import org.junit.Test

class DragDistanceTest {
    @Test
    fun fineMovesAndOneCoalescedMoveTravelTheSameDistance() {
        val fine = DragDistance()
        var position = 0
        repeat(100) { position = fine.advance(position, 0.4f, 500) }
        assertEquals(DragDistance().advance(0, 40f, 500), position)
        repeat(100) { position = fine.advance(position, -0.4f, 500) }
        assertEquals(0, position)
        repeat(100) { position = fine.advance(position, 0.6f, 500) }
        assertEquals(60, position)
    }

    @Test
    fun reversalAtEdgesCarriesNoOverscroll() {
        val pan = DragDistance()
        assertEquals(0, pan.advance(1, -91.45f, 100))
        assertEquals(1, pan.advance(0, 0.6f, 100))
        assertEquals(100, pan.advance(1, 140f, 100))
        assertEquals(99, pan.advance(100, -0.6f, 100))
    }

    @Test
    fun aNewContactStartsWithoutThePreviousFraction() {
        for (delta in listOf(0.4f, -0.4f)) {
            val nextContact = DragDistance()
            assertEquals(50, nextContact.advance(50, delta, 100))
            nextContact.reset()
            assertEquals(50, nextContact.advance(50, delta, 100))

            val continuous = DragDistance()
            assertEquals(50, continuous.advance(50, delta, 100))
            assertEquals(if (delta > 0) 51 else 49, continuous.advance(50, delta, 100))
        }
    }
}
