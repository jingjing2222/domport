package dev.domport

import org.junit.Assert.assertEquals
import org.junit.Test

class ReleaseMotionTest {
    private val motion = ReleaseMotion()

    private fun release(distance: Float, gap: Long, tracked: Float = 0f) =
        motion.velocity(tracked, distance, gap, 21, 130, 8000f)

    @Test
    fun sparseFinalMoveAndSmallContinuingUpRetainSignedVelocity() {
        // Recorded native swipe, event times relative to the original down.
        // The last move and up arrived at +145 and +171, not +103 and +146.
        for (sign in listOf(1f, -1f)) {
            motion.move(sign * (1178.7998f - 1027.5615f), 103L - 63L)
            assertEquals(sign * 1913.25f, release(sign * (1027.5615f - 1020f), 146L - 103L), 0.05f)
        }
    }

    @Test
    fun aHoldReversalOrPointerChangeCannotReuseAnEarlierStroke() {
        motion.move(160f, 40)
        assertEquals(0f, release(0f, 40))
        assertEquals(0f, release(-4f, 30))
        assertEquals(0f, release(0.5f, 43))
        assertEquals(0f, release(7f, 0))
        assertEquals(0f, release(Float.NaN, 15))
        assertEquals(0f, release(6f, 130))
        assertEquals(0f, release(12f, 61))
        assertEquals(1720f, release(12f, 60))
        motion.reset()
        assertEquals(0f, release(6f, 30))
        motion.move(4f, 20)
        assertEquals(0f, release(5f, 10))
        motion.move(80f, 0)
        assertEquals(0f, release(5f, 10))
    }

    @Test
    fun nativeEstimateWinsAndBothFallbackPathsRespectTheSpeedLimit() {
        motion.move(100f, 5)
        assertEquals(-720f, release(7f, 5, -720f))
        assertEquals(8000f, release(5f, 5))
        assertEquals(8000f, release(200f, 10))
        assertEquals(-1000f, release(-60f, 60))
        assertEquals(0f, release(70f, 240))
        assertEquals(0f, release(15f, 151))
        assertEquals(200f, release(30f, 150))
    }
}
