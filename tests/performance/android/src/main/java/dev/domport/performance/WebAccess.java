package dev.domport.performance;

import java.net.URI;

/** Restrict the measured WebView to its private replay or in-memory document. */
final class WebAccess {
    enum Decision { LOAD, EMPTY_ICON, BLOCK }

    static Decision decide(URI replay, boolean authoredIcon, String url, String method, boolean mainFrame) {
        if (url.startsWith("data:") || url.startsWith("about:") || url.startsWith("blob:"))
            return Decision.LOAD;
        // Chromium can ask for an icon even for loadDataWithBaseURL. Respond
        // locally only for that precise, uncaptured, same-origin subrequest.
        String origin = replay == null ? "https://sample.test" : replay.toString();
        if (!authoredIcon && !mainFrame && "GET".equals(method) && url.equals(origin + "/favicon.ico"))
            return Decision.EMPTY_ICON;
        if (replay != null && url.startsWith(origin + "/"))
            return Decision.LOAD;
        return Decision.BLOCK;
    }
}
