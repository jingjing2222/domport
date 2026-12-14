package dev.domport.performance;

/**
 * Own the one outstanding document query on the UI thread. A navigation
 * can retire a WebView evaluation without delivering a Java callback.
 * A late reply from that page must not consume the next page's request.
 */
final class PageRead {
    private long sequence;
    private boolean pending;

    boolean pending() { return pending; }

    long begin() {
        if (pending) throw new IllegalStateException("A document query is still in flight");
        pending = true;
        return ++sequence;
    }

    boolean accept(long ticket) {
        if (!pending || sequence != ticket) return false;
        pending = false;
        return true;
    }

    boolean current(long ticket) { return sequence == ticket; }

    void navigate() {
        ++sequence;
        pending = false;
    }
}
