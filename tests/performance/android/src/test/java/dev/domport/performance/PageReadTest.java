package dev.domport.performance;

public final class PageReadTest {
    public static void main(String[] args) {
        PageRead gate = new PageRead();
        long first = gate.begin();
        assert gate.pending();
        try {
            gate.begin();
            throw new AssertionError("Overlapping evaluations");
        } catch (IllegalStateException expected) {
            assert gate.pending();
        }

        // The first page never returns its evaluation.
        gate.navigate();
        assert !gate.pending() : "A retired page blocked the destination query";
        long second = gate.begin();
        assert !gate.accept(first) : "Old result substituted for the destination";
        assert gate.pending() : "Old callback consumed a newer query";
        assert gate.accept(second);
        assert !gate.accept(second) : "Duplicate callback accepted";
        assert gate.current(second);
        gate.navigate();
        assert !gate.current(second) : "A stale PixelCopy result crossed the navigation";
        long third = gate.begin();
        assert !gate.accept(second);
        assert gate.accept(third);
    }
}
