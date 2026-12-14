package dev.domport.bench

import org.junit.Assert.*
import org.junit.Test

class FrameTimelineTest {
    @Test fun observationsExcludePrimingAndMemoryCollection() {
        var reads = 0
        val tape = FrameTimeline {
            reads++
            105L
        }
        assertEquals(-1L, tape.interval(80))
        assertEquals(0, reads)
        assertEquals(0, tape.callbackCount)
        tape.begin()
        assertEquals(-1L, tape.interval(99))
        assertEquals(0L, tape.interval(99))
        assertEquals(9L, tape.interval(108))
        assertEquals(12L, tape.interval(120))
        tape.finish()
        assertEquals(-1L, tape.interval(140))
        assertEquals(-1L, tape.interval(159))
        assertEquals(99L, tape.firstFrameNs)
        assertEquals(105L, tape.firstCallbackNs)
        assertEquals(120L, tape.lastFrameNs)
        assertEquals(4, tape.callbackCount)
        assertEquals(1, reads)
    }

    @Test fun duplicateCallbacksAndLongClocksRetainTheirExactDeltas() {
        val edge = Long.MAX_VALUE - 33
        val tape = FrameTimeline { edge + 1 }
        tape.begin()
        val stamps = listOf(edge, edge + 1, edge + 1, edge + 13, edge + 33, edge + 33)
        val deltas = stamps.map(tape::interval)
        tape.finish()
        assertEquals(listOf(-1L, 1L, 0L, 12L, 20L, 0L), deltas)
        assertEquals(stamps.size, tape.callbackCount)
        assertEquals(edge, tape.firstFrameNs)
        assertEquals(edge + 1, tape.firstCallbackNs)
        assertEquals(Long.MAX_VALUE, tape.lastFrameNs)
        assertEquals(tape.lastFrameNs - tape.firstFrameNs, deltas.drop(1).sum())
    }

    @Test fun rejectReentryAndBackwardsTimestampsWithoutChangingTheTape() {
        val tape = FrameTimeline { 10L }
        assertThrows(IllegalStateException::class.java) { tape.finish() }
        tape.begin()
        assertThrows(IllegalStateException::class.java) { tape.begin() }
        assertThrows(IllegalStateException::class.java) { tape.interval(0L) }
        assertEquals(-1L, tape.interval(10))
        assertThrows(IllegalStateException::class.java) { tape.interval(9) }
        assertEquals(1L, tape.interval(11))
        tape.finish()
        assertThrows(IllegalStateException::class.java) { tape.finish() }
        assertThrows(IllegalStateException::class.java) { tape.begin() }
        assertEquals(2, tape.callbackCount)
    }
}
