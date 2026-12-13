package dev.domport.performance;

import java.util.Locale;
import java.util.Map;
import java.util.function.Supplier;

/** Resolve the observed CSS list in order. The view and mask probe must agree. */
final class FontStack {
    private FontStack() {}

    static Locale language(String tag) {
        if (tag.isEmpty()) return Locale.ROOT;
        try {
            return new Locale.Builder().setLanguageTag(tag).build();
        } catch (java.util.IllformedLocaleException invalid) {
            return Locale.ROOT;
        }
    }

    // The reference page supplies its own language, even when it is unknown.
    // A non-Hangul script subtag must not select the regional sans family.
    static boolean koreanSans(Locale language) {
        if (!"ko".equals(language.getLanguage())) return false;
        String script = language.getScript();
        return script.isEmpty() || "Kore".equals(script) || "Hang".equals(script);
    }

    static <T> T select(String css, Map<String, T> downloaded, T ui, Supplier<T> sans, T serif, T mono) {
        int start = 0;
        char quote = 0;
        for (int i = 0; i <= css.length(); ++i) {
            char c = i == css.length() ? ',' : css.charAt(i);
            if (c == '\\') {
                ++i;
                continue;
            }
            if (quote != 0) {
                if (c == quote) quote = 0;
                continue;
            }
            if (c == '\'' || c == '"') {
                quote = c;
                continue;
            }
            if (c != ',') continue;
            String part = css.substring(start, i).trim().toLowerCase(Locale.ROOT);
            start = i + 1;
            if (part.isEmpty()) continue;
            boolean quoted = part.charAt(0) == '\'' || part.charAt(0) == '"';
            String name = quoted ? part.substring(1, part.length() - 1) : part;
            if (!quoted) {
                switch (name) {
                    case "system-ui": return ui;
                    case "sans-serif": return sans.get();
                    case "serif": return serif;
                    case "monospace": return mono;
                }
            }
            T file = downloaded.get(name);
            if (file != null) return file;
            switch (name) {
                case "arial": case "helvetica": return ui;
                case "courier": case "courier new": return mono;
                case "times": case "times new roman": return serif;
            }
        }
        return sans.get();
    }

    // A static font with no weight axis needs the platform's synthetic
    // bold when CSS requests 700. Declaring it variable suppresses this.
    static String range(int weight, boolean hasWeightAxis) {
        if (weight < 1 || weight > 1000) throw new IllegalArgumentException("Font weight");
        return hasWeightAxis ? "1 1000" : Integer.toString(weight);
    }
}
