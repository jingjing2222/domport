package dev.domport

import android.graphics.Rect
import android.graphics.drawable.ColorDrawable
import android.os.Build
import android.view.View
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

    private fun visible(view: View, host: DomportView, viewport: Rect): Boolean {
        if (!view.isShown || view.alpha <= 0.01f) return false
        var ancestor = view.parent
        while (ancestor !== host) {
            if (ancestor !is View || ancestor.alpha <= 0.01f) return false
            ancestor = ancestor.parent
        }
        val area = Rect()
        if (view.getGlobalVisibleRect(area) && area.intersect(viewport)) {
            if (view is TextView && view.text.isNotBlank() && view.currentTextColor ushr 24 > 0) return true
            if (view is EditText && (view.hint?.isNotBlank() == true || view.background != null)) return true
            if (view is ImageView && view.drawable != null && view.imageAlpha > 0) return true
            val background = view.background
            if (background is ColorDrawable && background.color ushr 24 > 0) return true
        }
        return false
    }

    internal fun hasContent(host: DomportView): Boolean {
        if (!host.isAttachedToWindow || !host.isShown || host.windowVisibility != View.VISIBLE) return false
        var parent: View? = host
        while (parent != null) {
            if (parent.alpha <= 0.01f) return false
            parent = parent.parent as? View
        }
        val viewport = Rect()
        if (!host.getGlobalVisibleRect(viewport) || viewport.isEmpty) return false
        return host.anyDocumentView { visible(it, host, viewport) }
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
