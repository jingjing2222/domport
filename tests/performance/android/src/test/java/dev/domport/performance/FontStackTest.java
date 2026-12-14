package dev.domport.performance;

import java.util.Map;
import java.util.function.Supplier;

public final class FontStackTest {
    private static String select(String list) {
        Map<String, String> fonts = Map.of("trail sans", "file", "serif", "custom", "a, b", "compound");
        return FontStack.select(list, fonts, "system", () -> "regional", "text", "code");
    }

    public static void main(String[] args) {
        for (String tag : new String[]{"", "und", "en", "ko-Latn", "ko-u", "ko_KR", "en-KR"}) {
            assert !FontStack.koreanSans(FontStack.language(tag)) : "UI language leaked into " + tag;
        }
        for (String tag : new String[]{"ko", "ko-KR", "ko-Hang", "KO-kore", "ko-u-nu-latn"}) {
            assert FontStack.koreanSans(FontStack.language(tag)) : "Hangul family lost for " + tag;
        }
        assert FontStack.language("ko-u").equals(java.util.Locale.ROOT) : "Kept a partial language";
        assert FontStack.language("en-US").toLanguageTag().equals("en-US") : "Country was discarded";
        assert select("Missing, sans-serif, system-ui").equals("regional") : "Generic sans used the UI font";
        assert select("system-ui, sans-serif").equals("system") : "The UI font changed with locale";
        assert select("Arial, sans-serif").equals("system") : "A named UI face lost priority";
        assert select("serif, monospace").equals("text") : "A later generic displaced serif";
        assert select("monospace, 'Trail Sans'").equals("code") : "A later download displaced monospace";
        assert select("Missing, \"Trail Sans\", sans-serif").equals("file") : "A web font was dropped";
        assert select("'serif', serif").equals("custom") : "A quoted family became a generic";
        assert select("\"A, B\", monospace").equals("compound") : "A quoted comma split a family";
        assert select("unknown").equals("regional") : "Unknown name lost its fallback";
        Supplier<String> unused = () -> { throw new AssertionError("Unnecessary fallback shaping"); };
        assert FontStack.select("system-ui", Map.of(), "ui", unused, "serif", "mono").equals("ui");
        assert FontStack.range(400, false).equals("400") : "A static face advertised variable weights";
        assert FontStack.range(550, true).equals("1 1000") : "A variable face was frozen";
    }
}
