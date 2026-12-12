package dev.domport

import android.graphics.Rect
import android.graphics.drawable.ColorDrawable
import android.os.Build
import android.view.View
import android.view.ViewGroup
import android.view.ViewTreeObserver
import android.widget.EditText
import android.widget.ImageView
import android.widget.TextView

/** Wait for actual content in the traversal. An empty surface background,
 * a mount callback or a successful document lifecycle is insufficient. */
internal class BodyPresentation {
    private var epoch = 0L
    private var delivered = 0L
    private var cancel: (() -> Unit)? = null

    fun stop() {
        epoch++
        cancel?.invoke()
        cancel = null
    }

    private fun visible(view: View, viewport: Rect): Boolean {
        if (view.visibility != View.VISIBLE || view.alpha <= 0.01f) return false
        val area = Rect()
        if (view.getGlobalVisibleRect(area) && area.intersect(viewport)) {
            if (view is TextView && view.text.isNotBlank() && view.currentTextColor ushr 24 > 0) return true
            if (view is EditText || (view is ImageView && view.drawable != null)) return true
            val background = view.background
            if (background is ColorDrawable && background.color ushr 24 > 0) return true
        }
        return view is ViewGroup && (0 until view.childCount).any { visible(view.getChildAt(it), viewport) }
    }

    private fun hasContent(host: DomportView): Boolean {
        if (!host.isAttachedToWindow || !host.isShown || host.windowVisibility != View.VISIBLE) return false
        var parent: View? = host
        while (parent != null) {
            if (parent.alpha <= 0.01f) return false
            parent = parent.parent as? View
        }
        val viewport = Rect()
        if (!host.getGlobalVisibleRect(viewport) || viewport.isEmpty) return false
        return (0 until host.childCount).any { visible(host.getChildAt(it), viewport) }
    }

    fun schedule(host: DomportView, mount: HostEvent, presented: (HostEvent) -> Unit) {
        if (mount.generation == delivered) return
        stop()
        val ticket = epoch
        fun current() = epoch == ticket && host.generation == mount.generation && host.revision == mount.revision
        // Pre-draw only proposes a frame. Android can skip submission, and
        // the candidate can be covered or detached before the commit arrives.
        // Keep observing this revision until an actual visible frame is known.
        var pending = false
        var retries = 0
        var commit: Runnable? = null
        fun unregister() {
            val callback = commit
            val tree = host.viewTreeObserver
            if (callback != null && Build.VERSION.SDK_INT >= 29 && tree.isAlive) {
                tree.unregisterFrameCommitCallback(callback)
            }
            commit = null
        }
        val retry = Runnable {
            if (current() && pending) {
                unregister()
                pending = false
                // A timeout requests another traversal. It never establishes
                // that a frame was displayed. Stop forcing work while covered.
                if (retries++ < 4 && hasContent(host)) host.postInvalidateOnAnimation()
            }
        }
        fun afterTraversal() {
            host.postOnAnimation {
                if (!current()) return@postOnAnimation
                host.removeCallbacks(retry)
                unregister()
                pending = false
                if (!hasContent(host)) return@postOnAnimation
                delivered = mount.generation
                stop()
                presented(HostEvent(host.surfaceId, mount.generation, mount.revision, System.nanoTime()))
            }
        }
        val listener = object : ViewTreeObserver.OnPreDrawListener {
            override fun onPreDraw(): Boolean {
                if (!current() || pending || !hasContent(host)) return true
                pending = true
                if (Build.VERSION.SDK_INT >= 29 && host.isHardwareAccelerated) {
                    val callback = Runnable { afterTraversal() }
                    commit = callback
                    host.viewTreeObserver.registerFrameCommitCallback(callback)
                    host.postDelayed(retry, 250)
                } else afterTraversal()
                return true
            }
        }
        host.viewTreeObserver.addOnPreDrawListener(listener)
        cancel = {
            host.removeCallbacks(retry)
            unregister()
            val tree = host.viewTreeObserver
            if (tree.isAlive) tree.removeOnPreDrawListener(listener)
        }
        host.invalidate()
    }
}
