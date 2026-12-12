package dev.domport.extensions

import android.os.Looper
import dev.domport.generated.AndroidProbeSpec
import dev.domport.generated.NativeResult

/** Debug app only. A second explicit flag is required by the generated registry. */
class AndroidTestProbe(private val invoked: () -> Unit = {}) : AndroidProbeSpec {
    override fun ping(): NativeResult<String> {
        check(Looper.myLooper() == Looper.getMainLooper())
        invoked()
        return NativeResult.Ok("android")
    }
}
