package dev.domport.swipedriver;

import android.app.Activity;
import android.app.Instrumentation;
import android.app.UiAutomation;
import android.os.Bundle;
import android.os.SystemClock;
import android.view.InputDevice;
import android.view.MotionEvent;
import android.view.ViewConfiguration;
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
            // At most one DOWN, ceil(duration / 8) MOVEs and one UP.
            // Keep JSON construction and boxing out of the timed gesture.
            int capacity = 2 + (duration + 7) / 8;
            int[] actions = new int[capacity];
            float[] positions = new float[capacity];
            long[] times = new long[capacity];
            long[] issued = new long[capacity];
            long[] returned = new long[capacity];
            long[] recycled = new long[capacity];
            long[] due = new long[capacity];
            int count = 0;
            long down = SystemClock.uptimeMillis();
            long time = down;
            long start = down;
            // Pace independently of main-thread delivery. Never backdate a late sample or
            // replay missed moves in a burst. The receiver records its own times and history.
            for (;;) {
                long elapsed = time - start;
                int action = count == 0 ? MotionEvent.ACTION_DOWN :
                    elapsed >= duration ? MotionEvent.ACTION_UP : MotionEvent.ACTION_MOVE;
                float y = from + (to - from) * Math.min(1f, (float) elapsed / duration);
                MotionEvent event = MotionEvent.obtain(down, time, action, x, y,
                    action == MotionEvent.ACTION_UP ? 0f : 1f, 1f, 0, 1f, 1f, 0, 0);
                event.setSource(InputDevice.SOURCE_TOUCHSCREEN);
                try {
                    issued[count] = SystemClock.uptimeMillis();
                    if (!input.injectInputEvent(event, false)) throw new AssertionError("Injection failed");
                    returned[count] = SystemClock.uptimeMillis();
                } finally {
                    event.recycle();
                }
                int i = count++;
                recycled[i] = SystemClock.uptimeMillis();
                actions[i] = action;
                times[i] = time;
                positions[i] = y;
                if (action == MotionEvent.ACTION_UP) {
                    due[i] = -1;
                    break;
                }
                // The system synchronizes input windows on DOWN. Arm the
                // constant-speed segment only after a stationary contact.
                due[i] = action == MotionEvent.ACTION_DOWN ? recycled[i] + 8 :
                    Math.min(time + 8, start + duration);
                long wait = due[i] - SystemClock.uptimeMillis();
                if (wait > 0) SystemClock.sleep(wait);
                time = SystemClock.uptimeMillis();
                if (action == MotionEvent.ACTION_DOWN) {
                    start = time;
                    if (start - down >= ViewConfiguration.getLongPressTimeout())
                        throw new AssertionError("Delayed contact");
                }
            }
            JSONArray sent = new JSONArray();
            JSONArray phases = new JSONArray();
            for (int i = 0; i < count; ++i) {
                sent.put(new JSONArray().put(actions[i]).put(times[i]).put(positions[i]));
                phases.put(new JSONArray().put(issued[i]).put(returned[i]).put(recycled[i]).put(due[i]));
            }
            result.putString("samples", sent.toString());
            result.putString("phases", phases.toString());
            finish(Activity.RESULT_OK, result);
        } catch (Throwable failure) {
            result.putString("error", failure.toString());
            finish(Activity.RESULT_CANCELED, result);
        }
    }
}
