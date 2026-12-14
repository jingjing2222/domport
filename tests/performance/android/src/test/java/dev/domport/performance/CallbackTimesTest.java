package dev.domport.performance;

public final class CallbackTimesTest {
    public static void main(String[] args) {
        CallbackTimes data = new CallbackTimes();
        assert data.size() == 0 : "Nonempty before a callback";
        long start = 245012345678901L;
        // Two equal timestamps are real callbacks. A change in mode does
        // not imply that the callback period already follows the new mode.
        data.add(start, start + 500L, 4, 120_000);
        data.add(start, start + 700L, 4, 120_000);
        data.add(start + 16_666_667L, start + 23_000_000L, 9, 59_940);
        for (int i=3; i<2300; i++) {
            long at=start+16_666_667L*(i-1);
            data.add(at, at+999L, 9, 59_940);
        }
        assert data.size() == 2300 : "Lost a callback or truncated the long trace";
        assert data.frame(0) == start && data.frame(1) == start : "Retimed a duplicate";
        assert data.arrival(0) == start+500L && data.arrival(1) == start+700L : "Merged arrivals";
        assert data.frame(2)-data.frame(1) == 16_666_667L : "Arrival latency changed frame time";
        assert data.arrival(2) == start+23_000_000L : "Lost delivery latency";
        assert data.modeId(1) == 4 && data.modeId(2) == 9 : "Misattributed a mode transition";
        assert data.modeMilliHz(1) == 120_000 && data.modeMilliHz(2) == 59_940 : "Rounded away nominal cadence";
        for(int i=3; i<data.size(); i++) {
            long expected=start+16_666_667L*(i-1);
            assert data.frame(i) == expected && data.arrival(i) == expected+999L : "Unpaired callbacks after growth";
            assert data.modeId(i) == 9 && data.modeMilliHz(i) == 59_940 : "Missing display mode history";
        }
    }
}
