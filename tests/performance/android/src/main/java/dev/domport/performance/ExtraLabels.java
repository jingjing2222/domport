package dev.domport.performance;

import java.util.HashMap;
import java.util.Map;

/** Generated list markers and child-document text do not contribute to
 * innerText. Compare them independently, ignoring only line fragmentation. */
final class ExtraLabels {
    private final Map<String, String> runs = new HashMap<>();

    void add(int depth, boolean marker, boolean owner, String color, String text) {
        if (owner || (!marker && depth == 0)) return;
        StringBuilder compact = new StringBuilder();
        for (int i = 0; i < text.length(); ++i) {
            char c = text.charAt(i);
            if (!Character.isWhitespace(c) && !Character.isSpaceChar(c) && c != '\ufeff') compact.append(c);
        }
        if (compact.length() == 0) return;
        String key = depth + "/" + marker + "/" + color;
        runs.merge(key, compact.toString(), String::concat);
    }

    boolean matches(ExtraLabels observed) {
        return runs.equals(observed.runs);
    }
}
