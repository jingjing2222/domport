package dev.domport;

import java.util.ArrayList;
import java.util.Locale;
import java.util.function.Function;
import java.util.function.Supplier;

/** One ordered list for the document shaper and mounted TextView. Only an
 * unquoted generic family may select the regional sans-serif fallback. */
final class CssFamilies {
    private CssFamilies() {}

    // forLanguageTag silently keeps the valid prefix of an invalid tag
    // (for example, "ko-u"). Never select a regional face on that basis.
    static Locale documentLocale(String language) {
        if (language.isEmpty()) return Locale.ROOT;
        try {
            return new Locale.Builder().setLanguageTag(language).build();
        } catch (java.util.IllformedLocaleException invalid) {
            return Locale.ROOT;
        }
    }

    // null is reserved for DPT1/DPM1/DPM2. A present but empty tag explicitly
    // requests the web default, including lang="" below a Korean ancestor.
    static boolean useKoreanSans(String language, Locale ui) {
        if (language == null) return "ko".equals(ui.getLanguage());
        Locale locale = documentLocale(language);
        if (!"ko".equals(locale.getLanguage())) return false;
        String script = locale.getScript();
        return script.isEmpty() || "Kore".equals(script) || "Hang".equals(script);
    }

    private static final class Entry {
        final String name;
        final boolean unquoted;
        Entry(String name, boolean unquoted) {
            this.name = name;
            this.unquoted = unquoted;
        }
    }

    private static ArrayList<Entry> parse(String list) {
        ArrayList<Entry> entries = new ArrayList<>();
        StringBuilder token = new StringBuilder();
        char quote = 0;
        boolean quoted = false;
        for (int i = 0; i <= list.length(); i++) {
            char c = i == list.length() ? ',' : list.charAt(i);
            if (c == '\\' && i + 1 < list.length()) {
                token.append(list.charAt(++i));
            } else if (quote != 0) {
                if (c == quote) quote = 0;
                else token.append(c);
            } else if (c == '\'' || c == '"') {
                quoted = true;
                quote = c;
            } else if (c == ',') {
                String name = token.toString().trim();
                token.setLength(0);
                boolean generic = !quoted;
                quoted = false;
                if (name.isEmpty()) continue;
                entries.add(new Entry(name, generic));
            } else {
                token.append(c);
            }
        }
        return entries;
    }

    // A font-aware mount with a nonzero revision ends in the
    // registered name, preceded by any candidate local families.
    static String registeredName(String list) {
        ArrayList<Entry> entries = parse(list);
        if (entries.isEmpty()) return null;
        Entry last = entries.get(entries.size() - 1);
        if (last.unquoted) {
            switch (last.name.toLowerCase(Locale.ROOT)) {
                case "system-ui": case "sans-serif": case "monospace": case "serif": return null;
            }
        }
        return last.name;
    }

    static <T> T select(String list, Function<String, T> webFont, Function<String, T> named,
            T ui, Supplier<T> sans, T serif, T mono) {
        for (Entry entry : parse(list)) {
            String name = entry.name;
            boolean generic = entry.unquoted;
            String key = name.toLowerCase(Locale.ROOT);
            if (generic) {
                switch (key) {
                    case "sans-serif": return sans.get();
                    case "system-ui": return ui;
                    case "serif": return serif;
                    case "monospace": return mono;
                }
            }
            T custom = webFont.apply(name);
            if (custom != null) return custom;
            switch (key) {
                case "arial": case "helvetica": return ui;
                case "times": case "times new roman": return serif;
                case "courier": case "courier new": return mono;
            }
            T face = named.apply(name);
            if (face != null) return face;
        }
        return ui;
    }
}
