package dev.domport

import java.nio.ByteBuffer

/** This is the only owner of the private JNI entry points. Handles are
 * positive opaque integers, errors are negative DpStatus values. */
internal object SurfaceNative {
    init {
        System.loadLibrary("domport_android")
        check(version() == 1) { "Incompatible Domport ABI" }
    }
    @JvmStatic private external fun version(): Int
    @JvmStatic external fun create(surface: Long, width: Float, height: Float, scale: Float): Long
    @JvmStatic external fun resize(handle: Long, width: Float, height: Float, scale: Float): Int
    @JvmStatic external fun load(handle: Long, kind: Int, bytes: ByteArray, url: ByteArray): Long
    @JvmStatic external fun loadTrusted(handle: Long, source: ByteArray, manifest: ByteArray,
        app: ByteArray, origin: ByteArray, account: ByteArray, probes: Boolean, methods: IntArray): Long
    @JvmStatic external fun next(handle: Long, generation: Long, ticket: LongArray): Int
    @JvmStatic external fun complete(handle: Long, ticket: LongArray, result: Int, body: ByteArray): Int
    @JvmStatic external fun access(handle: Long, generation: Long, operation: Int, access: Int): Int
    @JvmStatic external fun width(handle: Long, generation: Long, result: LongArray): Int
    @JvmStatic external fun flush(handle: Long, statusAndToken: LongArray): ByteBuffer?
    @JvmStatic external fun image(handle: Long, generation: Long, key: Long): ByteArray?
    @JvmStatic external fun release(token: Long): Int
    @JvmStatic external fun ack(handle: Long, generation: Long, revision: Long, applied: Boolean): Int
    @JvmStatic external fun click(handle: Long, surface: Long, generation: Long, revision: Long,
        view: Long, x: Float, y: Float, monotonicNs: Long): Int
    // The three test adapter symbols only exist in the framework-fixtures binary.
    @JvmStatic external fun frameworkLoad(handle: Long, source: ByteArray): Long
    @JvmStatic external fun frameworkInspect(handle: Long, generation: Long, editor: ByteArray): ByteArray?
    @JvmStatic external fun frameworkStack(): Long
    @JvmStatic external fun close(handle: Long): Int
}
