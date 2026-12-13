package dev.domport

import android.os.Handler
import android.os.Looper

/** A HandlerThread's default stack can be smaller than the combined native
 * VM, layout and JNI stack. Queue startup work without blocking the UI. */
internal class DocumentQueue(name: String) {
    private val pending = ArrayDeque<Runnable>()
    private var target: Handler? = null

    init {
        Thread(null, Runnable {
            Looper.prepare()
            val handler = Handler(checkNotNull(Looper.myLooper()))
            synchronized(this) {
                while (pending.isNotEmpty()) handler.post(pending.removeFirst())
                target = handler
            }
            Looper.loop()
        }, name, 4L * 1024 * 1024).start()
    }

    @Synchronized fun post(task: Runnable) {
        val handler = target
        if (handler == null) pending.addLast(task) else handler.post(task)
    }
}
