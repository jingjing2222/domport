package dev.domport.bench

import android.view.MotionEvent.*
import org.junit.Assert.*
import org.junit.Test

class TapSequenceTest {
    private fun TapSequence.event(action: Int, ms: Long = 100, contact: Long = 100, id: Int = 7, n: Int = 1) =
        observe(action, contact, ms * 1_000_000L, n, id)
    private fun armed() = TapSequence().apply { arm(99_999_999L) }
    private fun pressed() = armed().apply { assertTrue(event(ACTION_DOWN)) }

    @Test fun acceptsOneContinuousContactEvenInTheSameMillisecond() {
        for (withMove in listOf(false, true)) {
            val tap = pressed()
            assertTrue(tap.requested)
            assertFalse(tap.complete)
            if (withMove) {
                assertTrue(tap.event(ACTION_MOVE, 105))
                assertTrue(tap.event(ACTION_MOVE, 106))
            }
            assertTrue(tap.event(ACTION_UP, if (withMove) 110 else 100))
            assertTrue(tap.complete)
            assertEquals(listOf(1, 1, 0), listOf(tap.down, tap.up, tap.cancel))
        }
    }

    @Test fun rejectsOrphanInputBeforeAndAfterArming() {
        val idle = TapSequence()
        assertFalse(idle.event(ACTION_DOWN))
        assertFalse(idle.requested)
        assertEquals(0, idle.down)
        for (action in listOf(ACTION_UP, ACTION_MOVE, ACTION_CANCEL, ACTION_OUTSIDE)) {
            val tap = armed()
            assertFalse(tap.event(action))
            assertFalse(tap.event(ACTION_DOWN))
            assertFalse(tap.complete)
        }
        assertFalse(armed().event(ACTION_DOWN, id = -1))
        assertFalse(armed().event(ACTION_DOWN, contact = 98))
        assertFalse(armed().event(ACTION_DOWN, contact = 101))
        assertFalse(armed().observe(ACTION_DOWN, 99, 99_999_998L, 1, 7))
        assertFalse(armed().event(ACTION_DOWN, n = 0))
    }

    @Test fun rejectsSubstitutedOrReorderedEvents() {
        for (action in listOf(ACTION_MOVE, ACTION_UP)) {
            assertFalse(pressed().event(action, 110, id = 8))
            assertFalse(pressed().event(action, 110, contact = 101))
            assertFalse(pressed().event(action, 110, n = 2))
            val tap = pressed()
            assertTrue(tap.event(ACTION_MOVE, 110))
            assertFalse(tap.event(action, 109))
            assertFalse(tap.event(ACTION_UP, 111))
            assertFalse(tap.complete)
        }
    }

    @Test fun cancellationAndAdditionalEventsRemainTerminal() {
        for (action in listOf(ACTION_DOWN, ACTION_CANCEL, ACTION_POINTER_DOWN, ACTION_POINTER_UP, ACTION_OUTSIDE)) {
            val tap = pressed()
            assertFalse(tap.event(action))
            assertFalse(tap.event(ACTION_UP, 104))
            assertFalse(tap.complete)
            assertEquals(if (action == ACTION_CANCEL) 1 else 0, tap.cancel)
        }
        val tap = pressed()
        assertTrue(tap.event(ACTION_UP, 110))
        assertFalse(tap.event(ACTION_UP, 110))
        assertFalse(tap.event(ACTION_UP, 110))
        assertEquals(2, tap.up)
        assertFalse(tap.complete)
        assertThrows(IllegalStateException::class.java) { tap.arm(200_000_000L) }
        assertThrows(IllegalStateException::class.java) { armed().arm(0L) }
    }

    @Test fun matchesTruncatedDownTimeAtTheRequestBoundary() {
        // downTime has millisecond resolution, while eventTimeNanos can
        // distinguish a later event within that same uptime millisecond.
        assertFalse(armed().observe(ACTION_DOWN, 100, 99_999_999L, 1, 7))
        val same = armed()
        assertTrue(same.observe(ACTION_DOWN, 99, 99_999_999L, 1, 0))
        assertTrue(same.observe(ACTION_UP, 99, 99_999_999L, 1, 0))
        assertTrue(same.complete)
        val earlier = armed()
        assertTrue(earlier.event(ACTION_DOWN, contact = 99))
        assertTrue(earlier.event(ACTION_UP, 101, contact = 99))
        assertTrue(earlier.complete)
    }

    @Test fun checksNanosecondsAndKeepsTheSameContactUntilRelease() {
        val tap = pressed()
        assertTrue(tap.observe(ACTION_MOVE, 100, 100_000_002L, 1, 7))
        assertFalse(tap.observe(ACTION_UP, 100, 100_000_001L, 1, 7))
        assertFalse(tap.complete)
        val delayed = pressed()
        assertTrue(delayed.event(ACTION_UP, 601))
        assertTrue(delayed.complete)
    }

    @Test fun invalidatesACompletedSequenceAndSaturatesCounts() {
        for (action in listOf(ACTION_MOVE, ACTION_CANCEL)) {
            val tap = pressed()
            assertTrue(tap.event(ACTION_UP))
            assertFalse(tap.event(action, n = if (action == ACTION_MOVE) 2 else 1))
            assertFalse(tap.complete)
        }
        val tap = pressed()
        repeat(2) { assertFalse(tap.event(ACTION_DOWN)) }
        assertEquals(2, tap.down)
        val aborted = pressed()
        repeat(3) { assertFalse(aborted.event(ACTION_CANCEL)) }
        assertEquals(2, aborted.cancel)
    }

    @Test fun requiresAnArmedClockAndPreservesUntrustedInputCounts() {
        assertThrows(IllegalStateException::class.java) { TapSequence().arm(-1L) }
        val tap = armed()
        assertFalse(tap.event(ACTION_DOWN, id = -1))
        assertEquals(1, tap.down)
        assertFalse(tap.complete)
        val idle = TapSequence()
        assertFalse(idle.event(ACTION_UP))
        assertEquals(0, idle.up)
        assertThrows(IllegalStateException::class.java) { idle.arm(100L) }
    }
}
