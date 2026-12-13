package dev.domport.performance;

import java.util.Arrays;

/**
 * Paired, unfiltered Choreographer observations. The common 5s sample fits
 * in the initial arrays. Encode only after the timed window has closed.
 */
final class CallbackTimes {
    private static final int INITIAL = 1024;
    private long[] frames = new long[INITIAL];
    private long[] arrivals = new long[INITIAL];
    private int[] modes = new int[INITIAL];
    private int[] rates = new int[INITIAL];
    private int count;

    void add(long frame, long arrival, int modeId, int modeMilliHz) {
        if (count == frames.length) {
            int capacity = count * 2;
            frames = Arrays.copyOf(frames, capacity);
            arrivals = Arrays.copyOf(arrivals, capacity);
            modes = Arrays.copyOf(modes, capacity);
            rates = Arrays.copyOf(rates, capacity);
        }
        frames[count] = frame;
        arrivals[count] = arrival;
        modes[count] = modeId;
        rates[count] = modeMilliHz;
        count++;
    }

    int size() { return count; }
    long frame(int index) { return frames[index]; }
    long arrival(int index) { return arrivals[index]; }
    int modeId(int index) { return modes[index]; }
    int modeMilliHz(int index) { return rates[index]; }
}
