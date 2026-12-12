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
import java.util.Locale;

/** The application process initializes Android's actual system font map. */
public final class TextProbe extends Instrumentation {
    private String input;
    private static native int surface();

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
            System.loadLibrary("textprobe");
            if (surface() != 0) throw new AssertionError("registered paragraph did not wrap");
            return "PASS live surface two HTML replacements, synchronous width and font reads, failed provisional script, mount and ACK";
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
        StringBuilder encoded = new StringBuilder("DPL1:");
        for (byte b : reply) {
            encoded.append(Character.forDigit((b >>> 4) & 15,16));
            encoded.append(Character.forDigit(b & 15,16));
        }
        return encoded.toString();
    }
}
