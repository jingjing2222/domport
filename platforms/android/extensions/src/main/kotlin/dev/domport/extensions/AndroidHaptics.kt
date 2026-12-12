package dev.domport.extensions

import android.os.Build
import android.os.Looper
import android.os.Vibrator
import android.os.VibratorManager
import android.view.HapticFeedbackConstants
import android.view.View
import dev.domport.generated.*
import java.lang.ref.WeakReference

/** The OS boolean reports whether Android performed the feedback request.
 * Perceived vibration is an independent physical observation. */
data class HapticAttempt(
    val event: Int, val invoked: Boolean, val returned: Boolean?,
    val outcome: String, val monotonicNs: Long,
)

internal fun interface Feedback {
    fun perform(event: Int, onInvocation: () -> Unit): Boolean
}

/** Uses no override flags, vibration permission, alternate actuator or retry. */
class AndroidHaptics internal constructor(
    private val available: () -> Boolean,
    private val permission: () -> Boolean,
    private val enabled: () -> Boolean,
    private val feedback: Feedback,
    private val observe: (HapticAttempt) -> Unit,
) : HapticsSpec {
    constructor(view: View, permission: () -> Boolean = { true },
                observe: (HapticAttempt) -> Unit = {}) : this(WeakReference(view), permission, observe)

    private constructor(view: WeakReference<View>, permission: () -> Boolean,
                        observe: (HapticAttempt) -> Unit) : this(
        available = {
            val context = view.get()?.context
            @Suppress("DEPRECATION")
            val vibrator = if (Build.VERSION.SDK_INT >= 31)
                context?.getSystemService(VibratorManager::class.java)?.defaultVibrator
            else context?.getSystemService(Vibrator::class.java)
            vibrator?.hasVibrator() == true
        },
        permission = permission,
        enabled = { view.get()?.isHapticFeedbackEnabled == true },
        feedback = Feedback { event, onInvocation ->
            val target = checkNotNull(view.get())
            check(target.isAttachedToWindow)
            onInvocation()
            target.performHapticFeedback(event)
        },
        observe = observe,
    )

    override fun selectionChanged(): NativeResult<Unit> {
        check(Looper.myLooper() == Looper.getMainLooper())
        val event = if (Build.VERSION.SDK_INT >= 34) HapticFeedbackConstants.SEGMENT_TICK
                    else HapticFeedbackConstants.CLOCK_TICK
        var invoked = false
        var returned: Boolean? = null
        val result = try {
            when {
                !permission() -> NativeResult.Denied(DomportDenial.PERMISSION)
                !enabled() -> NativeResult.Denied(DomportDenial.POLICY)
                !available() -> NativeResult.Unavailable(DomportUnavailable.UNSUPPORTED)
                else -> {
                    returned = feedback.perform(event) { invoked = true }
                    if (returned) NativeResult.Ok(Unit) else NativeResult.Failed("haptics.not_performed")
                }
            }
        } catch (_: SecurityException) {
            NativeResult.Denied(DomportDenial.PERMISSION)
        } catch (_: UnsupportedOperationException) {
            NativeResult.Unavailable(DomportUnavailable.UNSUPPORTED)
        } catch (_: RuntimeException) {
            NativeResult.Failed("haptics.execution")
        }
        val outcome = when (result) {
            is NativeResult.Ok -> "ok"
            is NativeResult.Denied -> if (result.reason == DomportDenial.PERMISSION) "permission" else "policy"
            is NativeResult.Unavailable -> "unsupported"
            is NativeResult.Failed -> result.code
            NativeResult.Cancelled -> "cancelled"
        }
        // An observation sink cannot change or repeat an already executed OS call.
        try { observe(HapticAttempt(event, invoked, returned, outcome, System.nanoTime())) }
        catch (_: RuntimeException) { /* Diagnostic only. */ }
        return result
    }
}
