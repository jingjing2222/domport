package dev.domport.swipedriver;

import android.app.Activity;
import android.app.Instrumentation;
import android.app.UiAutomation;
import android.os.Bundle;
import android.os.SystemClock;
import android.view.InputDevice;
import android.view.MotionEvent;
import org.json.JSONArray;

/** Separate test process. All samples still pass through Android's input dispatcher. */
public final class Swipe extends Instrumentation {
    private Bundle request;

    @Override public void onCreate(Bundle args) {
        request = args;
        start();
    }

    @Override public void onStart() {
        Bundle result = new Bundle();
        try {
            int x = Integer.parseInt(request.getString("x"));
            int from = Integer.parseInt(request.getString("from"));
            int to = Integer.parseInt(request.getString("to"));
            int duration = Integer.parseInt(request.getString("duration"));
            if (duration < 1 || duration > 1000) throw new IllegalArgumentException("duration");
            UiAutomation input = getUiAutomation(UiAutomation.FLAG_DONT_SUPPRESS_ACCESSIBILITY_SERVICES);
            JSONArray sent = new JSONArray();
            long down = SystemClock.uptimeMillis();
            long time = down;
            // Pace independently of main-thread delivery. Never backdate a late sample or
            // replay missed moves in a burst. The receiver records its own times and history.
            for (;;) {
                long elapsed = time - down;
                int action = sent.length() == 0 ? MotionEvent.ACTION_DOWN :
                    elapsed >= duration ? MotionEvent.ACTION_UP : MotionEvent.ACTION_MOVE;
                float y = from + (to - from) * Math.min(1f, (float) elapsed / duration);
                MotionEvent event = MotionEvent.obtain(down, time, action, x, y,
                    action == MotionEvent.ACTION_UP ? 0f : 1f, 1f, 0, 1f, 1f, 0, 0);
                event.setSource(InputDevice.SOURCE_TOUCHSCREEN);
                try {
                    if (!input.injectInputEvent(event, false)) throw new AssertionError("Injection failed");
                } finally {
                    event.recycle();
                }
                sent.put(new JSONArray().put(action).put(time).put(y));
                if (action == MotionEvent.ACTION_UP) break;
                long next = Math.min(time + 8, down + duration);
                SystemClock.sleep(Math.max(0L, next - SystemClock.uptimeMillis()));
                time = SystemClock.uptimeMillis();
            }
            result.putString("samples", sent.toString());
            finish(Activity.RESULT_OK, result);
        } catch (Throwable failure) {
            result.putString("error", failure.toString());
            finish(Activity.RESULT_CANCELED, result);
        }
    }
}
