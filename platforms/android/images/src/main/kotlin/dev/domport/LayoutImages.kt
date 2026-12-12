package dev.domport

import android.graphics.Bitmap
import android.graphics.Matrix
import android.os.Build
import android.view.View
import kotlin.math.abs
import kotlin.math.atan2
import kotlin.math.hypot

internal fun Batch.imageKeys(): Set<Long> = buildSet {
    for (op in ops) {
        val key = when (op) {
            is Op.Create -> op.props.image
            is Op.Update -> op.props.image
            else -> null
        }
        if (key != null && key != 0L) add(key)
    }
}

internal fun Batch.prepareImages(read: (Long) -> ByteArray?): Map<Long, Bitmap> {
    var remaining = 16_777_216L
    return imageKeys().associateWith { key ->
        val data = requireNotNull(read(key))
        val size = DomportImages.inspect(data)
        remaining -= (size ushr 32) * (size and 0xffffffffL)
        require(size != 0L && remaining >= 0)
        requireNotNull(DomportImages.decode(data))
    }
}

internal fun applyCssMatrix(view: View, transform: List<Float>, density: Float) {
    val (a, b, c, d) = transform
    val x = transform[4] * density
    val y = transform[5] * density
    // Native position properties participate in Android's transformed touch
    // dispatch. A general skew needs the complete animation matrix on 29+.
    val scale = hypot(a, b)
    val skew = abs(a * c + b * d) > 0.00001f
    if (Build.VERSION.SDK_INT >= 29) view.animationMatrix = null
    view.pivotX = 0f
    view.pivotY = 0f
    if (skew && Build.VERSION.SDK_INT >= 29) {
        view.rotation = 0f
        view.scaleX = 1f
        view.scaleY = 1f
        view.translationX = 0f
        view.translationY = 0f
        view.animationMatrix = Matrix().apply {
            setValues(floatArrayOf(a, c, x, b, d, y, 0f, 0f, 1f))
        }
    } else {
        view.translationX = x
        view.translationY = y
        view.rotation = Math.toDegrees(atan2(b, a).toDouble()).toFloat()
        view.scaleX = scale
        view.scaleY = if (scale > 0f) (a * d - b * c) / scale else hypot(c,d)
    }
}
