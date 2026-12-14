package dev.domport.bench

// One window per trial. The first frame can already have been scheduled
// when the trial begins. Its nominal time differs from callback delivery.
internal class FrameTimeline(private val now: () -> Long) {
    private var measuring = false
    private var sealed = false
    var firstFrameNs = 0L
        private set
    var firstCallbackNs = 0L
        private set
    var lastFrameNs = 0L
        private set
    var callbackCount = 0
        private set

    fun begin() {
        check(!measuring && !sealed)
        measuring = true
    }

    // Only the first callback reads the clock. Zero is a real interval.
    fun interval(frameTimeNs: Long): Long {
        if (!measuring) return -1L
        val previous = lastFrameNs
        check(frameTimeNs > 0L && frameTimeNs >= previous)
        if (callbackCount == 0) {
            firstFrameNs = frameTimeNs
            firstCallbackNs = now()
        }
        lastFrameNs = frameTimeNs
        callbackCount++
        return if (callbackCount == 1) -1L else frameTimeNs - previous
    }

    fun finish() {
        check(measuring)
        measuring = false
        sealed = true
    }
}
