package dev.domport;

import android.content.res.Resources;
import android.graphics.Paint;
import android.graphics.Typeface;
import android.graphics.fonts.Font;
import android.graphics.text.PositionedGlyphs;
import android.graphics.text.TextRunShaper;
import android.icu.text.Bidi;
import android.icu.text.BidiRun;
import android.os.Build;
import android.text.Layout;
import android.text.StaticLayout;
import android.text.TextDirectionHeuristics;
import android.text.TextPaint;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.LinkedHashMap;
import java.util.Locale;

/** Called by the document thread. Never touches a View, Window or Looper. */
public final class DomportText {
    static Typeface registeredTypeface(String family, int scope) {
        return registeredTypeface(family, scope, null);
    }
    static Typeface registeredTypeface(String family, int scope, String language) {
        String registered = CssFamilies.registeredName(family);
        if (registered == null || DomportWebFonts.face(scope, registered) == null) return null;
        return Paragraph.typeface(family, scope, language);
    }
    static Typeface systemTypeface(String family, String language) {
        return Paragraph.typeface(family, 0, language);
    }
    // Web text with unknown language must not pick up the UI's locale.
    // Legacy DPT1 callers without a tag retain the native Paint defaults.
    static void applyLocale(Paint paint, String tag, boolean typography) {
        if (tag.isEmpty() && !typography) return;
        Locale locale = CssFamilies.documentLocale(tag);
        if (paint.getTextLocales().size() != 1 || !locale.equals(paint.getTextLocale())) {
            paint.setTextLocales(new android.os.LocaleList(locale));
        }
    }

    private static Typeface genericSans(String language) {
        // Android WebView can resolve generic sans through a Korean primary
        // family while system-ui and form controls continue to use the UI font.
        if (Build.VERSION.SDK_INT >= 31 && CssFamilies.useKoreanSans(language, Locale.getDefault())) {
            return KoreanSans.FACE;
        }
        return Typeface.SANS_SERIF;
    }

    // Only use the installed face selected by the OS shaper. Do not depend
    // on private font file names, paths, vendors or a WebView instance.
    @android.annotation.TargetApi(31)
    private static final class KoreanSans {
        static final Typeface FACE = resolve();

        private static Typeface resolve() {
            Paint paint = new Paint(Paint.ANTI_ALIAS_FLAG);
            paint.setTypeface(Typeface.SANS_SERIF);
            paint.setTextSize(40);
            paint.setTextLocale(Locale.KOREAN);
            PositionedGlyphs sample = TextRunShaper.shapeTextRun("한", 0, 1, 0, 1, 0, 0, false, paint);
            if (sample.glyphCount() != 1 || sample.getGlyphId(0) == 0) return Typeface.SANS_SERIF;
            Font selected = sample.getFont(0);
            Locale locale = selected.getLocaleList().get(0);
            if (locale == null || !locale.getLanguage().equals("ko")) return Typeface.SANS_SERIF;
            android.graphics.fonts.FontFamily family =
                    new android.graphics.fonts.FontFamily.Builder(selected).build();
            return new Typeface.CustomFallbackBuilder(family).build();
        }
    }

    static Typeface styled(Typeface face, int weight, boolean italic) {
        if (Build.VERSION.SDK_INT >= 28) return Typeface.create(face, weight, italic);
        return Typeface.create(face, (weight >= 600 ? Typeface.BOLD : 0) | (italic ? Typeface.ITALIC : 0));
    }
    static String variations(int weight, boolean italic) {
        return "'wght' " + weight + ", 'ital' " + (italic ? 1 : 0);
    }
    // StaticLayout requires an integer width. Shape in subpixels, retaining
    // fractional advances even at non-integral display densities.
    private static final float SCALE = 8f;
    private DomportText() {}

    public static byte[] measure(byte[] request) {
        return new Paragraph(ByteBuffer.wrap(request).order(ByteOrder.LITTLE_ENDIAN)).layout();
    }

    private static String string(ByteBuffer input) {
        int size = input.getInt();
        if (size < 0 || size > input.remaining()) throw new IllegalArgumentException("string length");
        byte[] utf8 = new byte[size];
        input.get(utf8);
        return new String(utf8, StandardCharsets.UTF_8);
    }

    private static final class Writer extends ByteArrayOutputStream {
        void word(int n) {
            write(n); write(n >>> 8); write(n >>> 16); write(n >>> 24);
        }
        void scalar(float value) { word(Float.floatToRawIntBits(value / SCALE)); }
        void string(String value) {
            byte[] bytes = value.getBytes(StandardCharsets.UTF_8);
            word(bytes.length);
            write(bytes, 0, bytes.length);
        }
    }

    private static final class Cluster {
        float low, high;
        boolean rtl;
        ArrayList<Integer> glyphs;
        Cluster(float edge, boolean direction) {
            low = high = edge;
            rtl = direction;
        }
        void glyph(int index, int font) {
            if (glyphs == null) glyphs = new ArrayList<>();
            glyphs.add(index);
            glyphs.add(font);
        }
        void write(Writer out) {
            out.scalar(rtl ? high : low);
            out.scalar(rtl ? low : high);
            out.word(rtl ? 1 : 0);
            out.word(glyphs == null ? 0 : glyphs.size() / 2);
            if (glyphs != null) for (int value : glyphs) out.word(value);
        }
    }

    private static final class Paragraph {
        final long revision;
        final int width;
        final boolean typography;
        float[] controlMetrics;
        final boolean rtl;
        final Paint.FontMetrics strut;
        final TextPaint paint = new TextPaint(Paint.ANTI_ALIAS_FLAG | Paint.SUBPIXEL_TEXT_FLAG);
        final String text;
        final char[] chars;
        final int[] ends;
        final LinkedHashMap<String, Integer> fonts = new LinkedHashMap<>();

        Paragraph(ByteBuffer in) {
            int magic = in.getInt();
            typography = magic == 0x32545044;
            if (!typography && magic != 0x31545044) throw new IllegalArgumentException("DPT magic");
            revision = in.getLong();
            float size = in.getFloat();
            float constraint = in.getFloat();
            if (!Float.isFinite(size) || size <= 0 || size > 16384 || !Float.isFinite(constraint)
                    || constraint < 0 || constraint > 1000000) throw new IllegalArgumentException("dimensions");
            // Rounding down a max-content advance can break the final word
            // onto a second line when Taffy lays out the measured width.
            width = Math.max(1, (int)Math.ceil(constraint * SCALE));
            int direction = in.getInt();
            if (direction != 0 && direction != 1) throw new IllegalArgumentException("direction");
            rtl = direction == 1;
            int weight = typography ? in.getShort() : 400;
            int italic = typography ? in.get() : 0;
            if (weight < 1 || weight > 1000 || italic < 0 || italic > 1)
                throw new IllegalArgumentException("font style");
            String family = string(in);
            String locale = string(in);
            text = string(in);
            chars = text.toCharArray();
            if (chars.length > 1 << 20) throw new IllegalArgumentException("paragraph length");
            int count = in.getInt();
            if (count < 0 || count > chars.length || in.remaining() != 4 * count)
                throw new IllegalArgumentException("cluster count");
            ends = new int[count];
            int previous = 0;
            for (int i = 0; i < count; i++) {
                ends[i] = in.getInt();
                if (ends[i] <= previous || ends[i] > text.length()) throw new IllegalArgumentException("boundary");
                previous = ends[i];
            }
            if (previous != chars.length) throw new IllegalArgumentException("incomplete boundaries");
            paint.setTextSize(size * SCALE);
            if (typography) paint.setLinearText(true);
            Typeface base = typeface(family, (int) (revision >>> 32), typography ? locale : null);
            paint.setTypeface(typography ? styled(base, weight, italic == 1) : base);
            if (typography && Build.VERSION.SDK_INT >= 26)
                paint.setFontVariationSettings(variations(weight, italic == 1));
            applyLocale(paint, locale, typography);
            // For a Korean text run the generic sans glyphs may come from an
            // installed regional face. Keep their advances, weights and glyphs,
            // but take the normal line strut from Android's default sans.
            if (typography && base != Typeface.SANS_SERIF && base == genericSans(locale)) {
                TextPaint reference = new TextPaint(paint);
                reference.setTypeface(styled(Typeface.SANS_SERIF, weight, italic == 1));
                if (Build.VERSION.SDK_INT >= 26)
                    reference.setFontVariationSettings(variations(weight, italic == 1));
                strut = reference.getFontMetrics();
            } else {
                strut = null;
            }
        }

        private static Typeface typeface(String family, int scope, String language) {
            return CssFamilies.select(family, name -> DomportWebFonts.face(scope, name), name -> {
                Typeface face = Typeface.create(name, Typeface.NORMAL);
                return face.equals(Typeface.DEFAULT) ? null : face;
            }, Typeface.SANS_SERIF, () -> genericSans(language), Typeface.SERIF, Typeface.MONOSPACE);
        }

        int cluster(int index) {
            int at = Arrays.binarySearch(ends, index);
            return at >= 0 ? at + 1 : -at - 1;
        }

        byte[] layout() {
            StaticLayout.Builder builder = StaticLayout.Builder.obtain(text, 0, text.length(), paint, width)
                .setIncludePad(false).setAlignment(Layout.Alignment.ALIGN_NORMAL)
                .setTextDirection(rtl ? TextDirectionHeuristics.RTL : TextDirectionHeuristics.LTR)
                .setBreakStrategy(Layout.BREAK_STRATEGY_HIGH_QUALITY)
                .setHyphenationFrequency(Layout.HYPHENATION_FREQUENCY_NONE);
            if (Build.VERSION.SDK_INT >= 28) builder.setUseLineSpacingFromFallbacks(true);
            StaticLayout layout = builder.build();
            Bidi bidi = new Bidi(text, rtl ? Bidi.DIRECTION_RIGHT_TO_LEFT : Bidi.DIRECTION_LEFT_TO_RIGHT);
            Writer out = new Writer();
            out.word(typography ? 0x324c5044 : 0x314c5044);
            out.word((int)revision);
            out.word((int)(revision >>> 32));
            out.word(layout.getLineCount());
            float density = typography ? Resources.getSystem().getDisplayMetrics().density : 1f;
            Paint.FontMetrics metrics = typography ? paint.getFontMetrics() : null;
            Paint.FontMetrics lineFont = strut == null ? metrics : strut;
            float top = 0;
            for (int line = 0; line < layout.getLineCount(); line++) {
                int start = layout.getLineStart(line);
                int end = layout.getLineEnd(line);
                int first = cluster(start);
                int stop = cluster(end);
                if (end > start && (stop == 0 || ends[stop - 1] != end))
                    throw new IllegalStateException("line split a grapheme");
                int visibleEnd = end;
                if (end > start && (chars[end - 1] == '\n' || chars[end - 1] == '\r'
                        || chars[end - 1] == 0x2028 || chars[end - 1] == 0x2029))
                    visibleEnd = stop > 1 ? ends[stop - 2] : 0;
                float extent = layout.getLineWidth(line);
                float x = rtl ? width - extent : layout.getLineLeft(line);
                out.scalar(x);
                if (typography) {
                    // Round the ascender and descender separately in device
                    // pixels. Keep the platform's increased line spacing for
                    // a fallback font that reaches outside the primary face.
                    int up = layout.getLineBaseline(line) - layout.getLineTop(line);
                    int down = layout.getLineBottom(line) - layout.getLineBaseline(line);
                    float above = CssLineMetrics.side(-lineFont.ascent, -metrics.ascent, up, SCALE, density);
                    float below = CssLineMetrics.side(lineFont.descent, metrics.descent, down, SCALE, density);
                    out.scalar(top);
                    out.scalar(extent);
                    out.scalar(above + below);
                    out.scalar(top + above);
                    out.scalar(0);
                    out.scalar(0);
                    top += above + below;
                } else {
                    out.scalar(layout.getLineTop(line));
                    out.scalar(extent);
                    out.scalar(layout.getLineBottom(line) - layout.getLineTop(line));
                    out.scalar(layout.getLineBaseline(line));
                }
                out.word(stop - first);
                Cluster[] row = new Cluster[stop - first];
                for (int i = 0; i < row.length; i++) row[i] = new Cluster(rtl ? x : x + extent, rtl);
                if (visibleEnd > start) {
                    Bidi visual = bidi.createLineBidi(start, visibleEnd);
                    for (int r = 0; r < visual.countRuns(); r++) {
                        BidiRun run = visual.getVisualRun(r);
                        int low = start + run.getStart();
                        int high = start + run.getLimit();
                        boolean reverse = run.isOddRun();
                        // Paint measures glyph advances but Layout expands tabs.
                        // Shape the spans on either side independently, walking
                        // visual order even when logical offsets run backwards.
                        if (layout.getLineContainsTab(line)) {
                            int boundary = reverse ? high : low;
                            for (int j = 0; j < high - low; j++) {
                                int tab = reverse ? high - j - 1 : low + j;
                                if (chars[tab] != '\t') continue;
                                int from = reverse ? tab + 1 : boundary;
                                int to = reverse ? boundary : tab;
                                if (from < to) x += map(from, to, reverse, x, first, row);
                                float before = layout.getPrimaryHorizontal(tab);
                                // For a soft wrap the end offset belongs to
                                // the next line, not to this tab's far edge.
                                float after = tab + 1 < end || line + 1 == layout.getLineCount()
                                    ? layout.getPrimaryHorizontal(tab + 1)
                                    : (rtl ? width - extent : layout.getLineLeft(line) + extent);
                                Cluster c = row[cluster(tab) - first];
                                c.rtl = before > after;
                                c.low = Math.min(before, after);
                                c.high = Math.max(before, after);
                                x = c.high;
                                boundary = reverse ? tab : tab + 1;
                            }
                            if (reverse) high = boundary; else low = boundary;
                        }
                        if (low < high) x += map(low, high, reverse, x, first, row);
                    }
                }
                for (Cluster c : row) c.write(out);
                if (out.size() > 64 << 20) throw new IllegalArgumentException("measurement length");
            }
            out.word(fonts.size());
            for (String name : fonts.keySet()) out.string(name);
            if (controlMetrics != null) {
                out.word(0x31435044); // DPC1, em ratios (not CSS coordinates)
                for (float ratio : controlMetrics) out.word(Float.floatToRawIntBits(ratio));
            }
            return out.toByteArray();
        }

        // The ICU visual runs supply direction and order. Advances come from
        // the same native shaper as StaticLayout, with full run context.
        float map(int start, int end, boolean reverse, float left, int first, Cluster[] row) {
            int count = end - start;
            float[] advances = new float[count];
            float total;
            if (Build.VERSION.SDK_INT >= 29) {
                total = paint.getTextRunAdvances(chars, start, count, start, count, reverse, advances, 0);
            } else {
                total = 0;
                for (int n = start; n < end; ) {
                    int next = Math.min(ends[cluster(n)], end);
                    float pos = paint.getRunAdvance(chars, start, end, start, end, reverse, next);
                    advances[n - start] = pos - total;
                    total = pos;
                    n = next;
                }
            }
            float cursor = reverse ? left + total : left;
            int at = cluster(start);
            for (int n = start; n < end; at++) {
                int next = Math.min(ends[at], end);
                float advance = 0;
                for (int i = n; i < next; i++) advance += advances[i - start];
                float edge = cursor + (reverse ? -advance : advance);
                Cluster c = row[at - first];
                c.rtl = reverse;
                c.low = Math.min(cursor, edge);
                c.high = Math.max(cursor, edge);
                cursor = edge;
                n = next;
            }
            if (Build.VERSION.SDK_INT >= 31)
                Glyphs.map(this, start, count, reverse, left, first, row, cluster(start), at);
            return total;
        }
    }

    // The public glyph IDs and actual fallback Font objects are available on
    // API 31+. Older devices retain the platform's native cluster geometry.
    private static final class Glyphs {
        static void map(Paragraph p, int start, int count, boolean rtl, float left, int first,
                        Cluster[] row, int begin, int end) {
            PositionedGlyphs glyphs = TextRunShaper.shapeTextRun(p.chars, start, count, start, count,
                0, 0, rtl, p.paint);
            for (int i = 0; i < glyphs.glyphCount(); i++) {
                float x = left + glyphs.getGlyphX(i) + 0.01f;
                int low = begin, high = end;
                while (low < high) {
                    int mid = (low + high) >>> 1;
                    Cluster c = row[mid - first];
                    if (rtl ? c.low > x : c.high <= x) low = mid + 1;
                    else high = mid;
                }
                Cluster c = row[Math.min(low, end - 1) - first];
                Font font = glyphs.getFont(i);
                if (p.typography && i == 0 && p.text.equals("0")) {
                    // Use the face selected for the editor's cached digit
                    // probe. This requires no separate font lookup or run.
                    p.controlMetrics = controlMetrics(font.getBuffer(), font.getTtcIndex());
                }
                File file = font.getFile();
                String name = file == null ? "font-" + font.getSourceIdentifier() : file.getName();
                Integer face = p.fonts.get(name);
                if (face == null) { face = p.fonts.size(); p.fonts.put(name, face); }
                c.glyph(glyphs.getGlyphId(i), face);
            }
        }
    }

    // SFNT table offsets are file-relative, including in a TrueType Collection.
    // A missing or unusable metric leaves the ordinary digit advance available.
    static float[] controlMetrics(ByteBuffer source, int faceIndex) {
        ByteBuffer data = source.duplicate().order(ByteOrder.BIG_ENDIAN);
        int limit = data.limit();
        if (limit < 12 || faceIndex < 0) return null;
        int start = 0;
        if (data.getInt(0) == 0x74746366) { // ttcf
            int count = data.getInt(8);
            if (faceIndex >= count || count > (limit - 12) / 4) return null;
            start = data.getInt(12 + faceIndex * 4);
        } else if (faceIndex != 0) return null;
        if (start < 0 || start > limit - 12) return null;
        int tables = data.getShort(start + 4) & 0xffff;
        if (tables == 0 || tables > 512 || tables > (limit - start - 12) / 16) return null;
        int head = -1, os = -1;
        for (int i = 0; i < tables; i++) {
            int entry = start + 12 + i * 16;
            int tag = data.getInt(entry);
            int offset = data.getInt(entry + 8);
            int length = data.getInt(entry + 12);
            if (offset < 0 || length < 0 || length > limit - offset) return null;
            if (tag == 0x68656164) { // head
                if (head >= 0 || length < 44) return null;
                head = offset;
            } else if (tag == 0x4f532f32) { // OS/2
                if (os >= 0 || length < 4) return null;
                os = offset;
            }
        }
        if (head < 0 || os < 0) return null;
        int units = data.getShort(head + 18) & 0xffff;
        int mean = data.getShort(os + 2);
        int max = data.getShort(head + 40) - data.getShort(head + 36);
        if (units < 16 || units > 16384 || mean <= 0 || max < mean || max > 64 * units) return null;
        return new float[] {(float)mean / units, (float)max / units};
    }
}
