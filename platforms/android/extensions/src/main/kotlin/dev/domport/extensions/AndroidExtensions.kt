package dev.domport.extensions

import android.os.Looper
import dev.domport.DomportExtensions
import dev.domport.ExtensionRequest
import dev.domport.ExtensionResponse
import dev.domport.generated.*

/** Construct one provider per surface. The caller owns access decisions and
 * supplies the actual current generation and current policy, never JS values.
 * Requests arrive on the main looper in native dispatch order. */
class AndroidExtensions(
    private val surfaceId: Long,
    private val generation: () -> Long,
    private val registry: DomportExtensionRegistry,
    private val access: (DomportMethod) -> DomportDenial?,
) : DomportExtensions {
    private var retired = 0L
    private var current = 0L
    private var lastRequest = 0L
    private val executing = mutableSetOf<Pair<Long, Long>>()

    private fun mainThread() = check(Looper.myLooper() == Looper.getMainLooper())
    val methods: List<DomportMethod>
        get() { mainThread(); return registry.registeredMethods }

    override fun submit(request: ExtensionRequest, completion: (ExtensionResponse) -> Unit) {
        mainThread()
        val doc = request.generation
        if (doc <= retired || doc < current || generation() != doc || request.surfaceId != surfaceId) return
        if (doc != current) {
            lastRequest = 0
            current = doc
        }
        // P08 allocates each request once, in strictly increasing order.
        if (request.requestId <= lastRequest) return
        lastRequest = request.requestId
        val method = methods.singleOrNull {
            it.capability == request.capability && it.id == request.methodId.toLong()
        }
        val key = doc to request.requestId
        executing.add(key)
        val result = try {
            when {
                method == null -> ExtensionResponse.Unsupported
                method.major != request.major.toLong() -> ExtensionResponse.Incompatible
                request.payload.isNotEmpty() -> ExtensionResponse.Failed("domport.invalid_arguments")
                else -> when (access(method)) {
                    DomportDenial.POLICY -> ExtensionResponse.PolicyDenied
                    DomportDenial.PERMISSION -> ExtensionResponse.PermissionDenied
                    null -> {
                        if (generation() != doc || doc <= retired || key !in executing) {
                            executing.remove(key)
                            return
                        }
                        registry.dispatch(method).response()
                    }
                }
            }
        } catch (_: SecurityException) { ExtensionResponse.PermissionDenied }
          catch (_: RuntimeException) { ExtensionResponse.Failed("domport.native_call") }
        if (generation() == doc && doc > retired && executing.remove(key)) completion(result)
        else executing.remove(key)
    }

    override fun cancel(generation: Long, requestId: Long) {
        mainThread()
        // A permission or native callback may re-enter the host and cancel
        // while the current invocation is still on the stack.
        executing.remove(generation to requestId)
    }

    override fun close(generation: Long) {
        mainThread()
        retired = maxOf(retired, generation)
        executing.removeAll { it.first <= retired }
    }
}

private fun NativeResult<DomportValue>.response(): ExtensionResponse = when (this) {
    is NativeResult.Ok -> when (val result = value) {
        DomportValue.Void -> ExtensionResponse.Ok(byteArrayOf())
        is DomportValue.StringValue -> ExtensionResponse.Ok(result.value.toByteArray())
        else -> ExtensionResponse.Failed("domport.invalid_result")
    }
    is NativeResult.Unavailable -> when (reason) {
        DomportUnavailable.UNSUPPORTED -> ExtensionResponse.Unsupported
        DomportUnavailable.INCOMPATIBLE -> ExtensionResponse.Incompatible
    }
    is NativeResult.Denied -> when (reason) {
        DomportDenial.PERMISSION -> ExtensionResponse.PermissionDenied
        DomportDenial.POLICY -> ExtensionResponse.PolicyDenied
    }
    NativeResult.Cancelled -> ExtensionResponse.Cancelled
    is NativeResult.Failed -> ExtensionResponse.Failed(code)
}
