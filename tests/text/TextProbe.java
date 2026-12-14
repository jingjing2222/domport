package dev.domport;

import android.app.Activity;
import android.app.Instrumentation;
import android.graphics.Paint;
import android.graphics.Path;
import android.graphics.RectF;
import android.graphics.Typeface;
import android.os.Bundle;
import android.text.StaticLayout;
import android.text.TextDirectionHeuristics;
import android.text.TextPaint;
import android.util.Log;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.util.Locale;

/** The application process initializes Android's actual system font map. */
public final class TextProbe extends Instrumentation {
    private String input;
    private static native int surface();

    // The font bytes are untrusted, including the TTC face and table directory.
    private static void checkFontDirectory() {
        ByteBuffer b = ByteBuffer.allocate(144).order(ByteOrder.BIG_ENDIAN);
        b.putInt(0, 0x74746366).putInt(8, 2).putInt(12, 128).putInt(16, 20);
        b.putShort(24, (short)2);
        b.putInt(32, 0x68656164).putInt(40, 64).putInt(44, 76);
        b.putInt(48, 0x4f532f32).putInt(56, 140).putInt(60, 4);
        b.putShort(82, (short)1000).putShort(100, (short)-300).putShort(104, (short)1200);
        b.putShort(142, (short)550);
        float[] actual = DomportText.controlMetrics(b, 1);
        if (actual == null || actual[0] != .55f || actual[1] != 1.5f)
            throw new AssertionError("wrong font metrics");
        for (int end = 0; end < b.capacity(); end++) {
            b.limit(end);
            if (DomportText.controlMetrics(b, 1) != null) throw new AssertionError("truncated table");
        }
        b.clear();
        for (int face : new int[] {-1, 0, 2, Integer.MAX_VALUE})
            if (DomportText.controlMetrics(b, face) != null) throw new AssertionError("face index");
        for (int offset : new int[] {8, 16, 24, 40, 44, 56, 60, 82}) {
            int saved = b.getInt(offset);
            b.putInt(offset, Integer.MAX_VALUE);
            if (DomportText.controlMetrics(b, 1) != null) throw new AssertionError("bad font field");
            b.putInt(offset, saved);
        }
    }

    private static void checkLanguage() {
        for (String tag : new String[]{"", "en", "und", "ja", "ko-Latn"}) {
            if (DomportText.systemTypeface("sans-serif", tag) != Typeface.SANS_SERIF)
                throw new AssertionError("unexpected regional fallback " + tag);
        }
        if (DomportText.systemTypeface("system-ui", "ko") != Typeface.SANS_SERIF)
            throw new AssertionError("system-ui must keep its UI face");
        TextPaint paint = new TextPaint();
        paint.setTextLocale(Locale.KOREA);
        DomportText.applyLocale(paint, "", false);
        if (!Locale.KOREA.equals(paint.getTextLocale())) throw new AssertionError("legacy default");
        DomportText.applyLocale(paint, "", true);
        if (!Locale.ROOT.equals(paint.getTextLocale())) throw new AssertionError("unknown web language");
        for (String tag : new String[]{"ko-KR", "zh-Hant", "ja", "und", "ar-EG"}) {
            DomportText.applyLocale(paint, tag, true);
            if (!Locale.forLanguageTag(tag).equals(paint.getTextLocale()))
                throw new AssertionError("document language " + tag);
        }
        paint.setTextLocales(new android.os.LocaleList(Locale.KOREA, Locale.JAPAN));
        DomportText.applyLocale(paint, "ko-KR", true);
        if (!new android.os.LocaleList(Locale.KOREA).equals(paint.getTextLocales()))
            throw new AssertionError("leaked secondary UI locale");
        DomportText.applyLocale(paint, "ko-u", true);
        if (!new android.os.LocaleList(Locale.ROOT).equals(paint.getTextLocales()))
            throw new AssertionError("truncated ill-formed locale");
        DomportText.applyLocale(paint, "ja", false);
        if (!Locale.JAPANESE.equals(paint.getTextLocale())) throw new AssertionError("legacy explicit");
    }

    @Override public void onCreate(Bundle args) {
        input = args.getString("request");
        start();
    }
    @Override public void onStart() {
        Bundle result = new Bundle();
        try {
            result.putString("stream", runRequest());
            finish(Activity.RESULT_OK, result);
        } catch (Throwable failure) {
            result.putString("stream", Log.getStackTraceString(failure));
            finish(Activity.RESULT_CANCELED, result);
        }
    }
    private String runRequest() {
        if (input.equals("surface")) {
            checkFontDirectory();
            checkLanguage();
            System.loadLibrary("textprobe");
            if (surface() != 0) throw new AssertionError("registered paragraph did not wrap");
            return "PASS live surface DPM1, DPM2 and DPM3, two HTML replacements each, synchronous width and font reads, failed provisional script, mount and ACK";
        }
        if (input.startsWith("font-")) {
            byte[] data = android.util.Base64.decode(input.substring(5), android.util.Base64.DEFAULT);
            if (DomportWebFonts.install(41, "Alias", new byte[]{1, 2}) ||
                !DomportWebFonts.install(41, "Alias", data) || DomportWebFonts.face(42, "Alias") != null)
                throw new AssertionError("font registration or scope failure");
            Paint text = new Paint(Paint.ANTI_ALIAS_FLAG | Paint.SUBPIXEL_TEXT_FLAG);
            text.setTextSize(19);
            if (!DomportWebFonts.install(41, "A, B", data)) throw new AssertionError("comma font");
            Typeface alias = DomportWebFonts.face(41, "alias");
            if (DomportText.registeredTypeface("Missing, Alias", 41) != alias ||
                DomportText.registeredTypeface("Alias", 42) != null ||
                DomportText.registeredTypeface("Missing, \"A, B\"", 41) != DomportWebFonts.face(41, "A, B") ||
                DomportText.registeredTypeface("Arial, Alias", 41) != Typeface.SANS_SERIF ||
                DomportText.registeredTypeface("monospace, Alias", 41) != Typeface.MONOSPACE)
                throw new AssertionError("mounted font order");
            text.setTypeface(alias);
            if (Math.abs(text.measureText("IIII") - 76) > .1) throw new AssertionError("wrong face");
            DomportWebFonts.release(41);
            if (DomportWebFonts.face(41, "alias") != null ||
                DomportText.registeredTypeface("Missing, Alias", 41) != null ||
                Math.abs(text.measureText("IIII") - 76) > .1) throw new AssertionError("stale font");
            return "PASS Android web font 76px, malformed, isolation and release";
        }
        if (input.startsWith("reference-")) {
            final String text = input.equals("reference-tabs") ? "a\tb\t한글" : "Ab한글0123";
            final int scale = 8;
            TextPaint paint = new TextPaint(Paint.ANTI_ALIAS_FLAG | Paint.SUBPIXEL_TEXT_FLAG);
            paint.setTextSize(18 * scale);
            paint.setTypeface(input.equals("reference-serif") ? Typeface.SERIF : Typeface.SANS_SERIF);
            paint.setTextLocale(Locale.forLanguageTag("ko-KR"));
            StaticLayout layout = StaticLayout.Builder.obtain(text, 0, text.length(), paint, 480 * scale)
                .setTextDirection(TextDirectionHeuristics.LTR).setIncludePad(false).build();
            if (input.equals("reference-tabs")) {
                StringBuilder ref = new StringBuilder("TABS:");
                for (int i = 0; i <= text.length(); i++)
                    ref.append(layout.getPrimaryHorizontal(i) / scale).append(' ');
                return ref.toString();
            }
            Path selection = new Path();
            layout.getSelectionPath(1, 5, selection);
            RectF rect = new RectF();
            selection.computeBounds(rect, true);
            float start = layout.getPrimaryHorizontal(2);
            float x = start + (layout.getPrimaryHorizontal(3) - start) * 0.2f;
            int hit = layout.getOffsetForHorizontal(0, x);
            return "REF1:" + rect.left / scale + " " + rect.right / scale + " " + x / scale + " " + hit;
        }
        byte[] bytes = new byte[input.length()/2];
        for (int i = 0; i < bytes.length; i++) bytes[i] = (byte) Integer.parseInt(input.substring(i*2,i*2+2),16);
        byte[] reply = DomportText.measure(bytes);
        if (reply[3] != bytes[3]) throw new AssertionError("wrong text response version");
        StringBuilder encoded = new StringBuilder("DPL1:");
        for (byte b : reply) {
            encoded.append(Character.forDigit((b >>> 4) & 15,16));
            encoded.append(Character.forDigit(b & 15,16));
        }
        return encoded.toString();
    }
}
