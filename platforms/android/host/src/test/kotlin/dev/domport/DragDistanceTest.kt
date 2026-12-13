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
    fun reversalAtEdgesAndNewGesturesCarryNoOverscroll() {
        val pan = DragDistance()
        assertEquals(0, pan.advance(1, -91.45f, 100))
        assertEquals(1, pan.advance(0, 0.6f, 100))
        assertEquals(100, pan.advance(1, 140f, 100))
        assertEquals(99, pan.advance(100, -0.6f, 100))
        pan.reset()
        assertEquals(99, pan.advance(99, -0.4f, 100))
        pan.reset()
        assertEquals(99, pan.advance(99, -0.4f, 100))
    }
}
