package dev.domport.performance;

/** A window may request a cadence without switching the panel resolution. */
final class DisplayModes {
    private DisplayModes() {}

    static final class Mode {
        final int id;
        final int width;
        final int height;
        final float hz;

        Mode(int id, int width, int height, float hz) {
            this.id = id;
            this.width = width;
            this.height = height;
            this.hz = hz;
        }
    }

    static int preferred(int width, int height, int hz, Mode[] modes) {
        for (Mode mode : modes) {
            if (mode.width == width && mode.height == height && Math.abs(mode.hz - hz) < 0.2f) {
                return mode.id;
            }
        }
        // Android's zero leaves selection to the system. The measured
        // cadence must still match the scheduled rate at every interval.
        return 0;
    }
}
