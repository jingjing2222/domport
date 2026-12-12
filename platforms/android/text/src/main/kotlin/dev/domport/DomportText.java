package dev.domport;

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
    static Typeface systemTypeface(String family) {
        return Paragraph.typeface(family, 0);
    }
    static Typeface styled(Typeface face, int weight, boolean italic) {
        if (Build.VERSION.SDK_INT >= 28) return Typeface.create(face, weight, italic);
        return Typeface.create(face, (weight >= 600 ? Typeface.BOLD : 0) | (italic ? Typeface.ITALIC : 0));
    }
    static String variations(int weight, boolean italic) {
        return "'wght' " + weight + ", 'ital' " + (italic ? 1 : 0);
    }
    // StaticLayout requires an integer width. Measure in subpixels and convert
    // every coordinate back to CSS units, independently of device density.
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
        final boolean rtl;
        final TextPaint paint = new TextPaint(Paint.ANTI_ALIAS_FLAG | Paint.SUBPIXEL_TEXT_FLAG);
        final String text;
        final char[] chars;
        final int[] ends;
        final LinkedHashMap<String, Integer> fonts = new LinkedHashMap<>();

        Paragraph(ByteBuffer in) {
            int magic = in.getInt();
            boolean typography = magic == 0x32545044;
            if (!typography && magic != 0x31545044) throw new IllegalArgumentException("DPT magic");
            revision = in.getLong();
            float size = in.getFloat();
            float constraint = in.getFloat();
            if (!Float.isFinite(size) || size <= 0 || size > 16384 || !Float.isFinite(constraint)
                    || constraint < 0 || constraint > 1000000) throw new IllegalArgumentException("dimensions");
            width = Math.max(1, Math.round(constraint * SCALE));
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
            Typeface base = typeface(family, (int) (revision >>> 32));
            paint.setTypeface(typography ? styled(base, weight, italic == 1) : base);
            if (typography && Build.VERSION.SDK_INT >= 26)
                paint.setFontVariationSettings(variations(weight, italic == 1));
            if (!locale.isEmpty()) paint.setTextLocale(Locale.forLanguageTag(locale));
        }

        private static Typeface typeface(String family, int scope) {
            for (String raw : family.split(",")) {
                String name = raw.trim().replace("\"", "").replace("'", "");
                Typeface installed = DomportWebFonts.face(scope, name);
                if (installed != null) return installed;
                switch (name.toLowerCase(Locale.ROOT)) {
                    case "system-ui":
                    case "sans-serif": return Typeface.SANS_SERIF;
                    case "monospace": return Typeface.MONOSPACE;
                    case "serif": return Typeface.SERIF;
                    default:
                        Typeface face = Typeface.create(name, Typeface.NORMAL);
                        if (!face.equals(Typeface.DEFAULT)) return face;
                }
            }
            return Typeface.DEFAULT;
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
            out.word(0x314c5044);
            out.word((int)revision);
            out.word((int)(revision >>> 32));
            out.word(layout.getLineCount());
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
                out.scalar(layout.getLineTop(line));
                out.scalar(extent);
                out.scalar(layout.getLineBottom(line) - layout.getLineTop(line));
                out.scalar(layout.getLineBaseline(line));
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
                File file = font.getFile();
                String name = file == null ? "font-" + font.getSourceIdentifier() : file.getName();
                Integer face = p.fonts.get(name);
                if (face == null) { face = p.fonts.size(); p.fonts.put(name, face); }
                c.glyph(glyphs.getGlyphId(i), face);
            }
        }
    }
}
