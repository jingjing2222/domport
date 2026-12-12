#include "domport.h"
#include <jni.h>
#include "domport_extensions.h"
#if __has_include("domport_text_android.h")
#include "domport_text_android.h"
#endif
#include <stdlib.h>
#include <string.h>
#include <limits.h>

#define JNI_METHOD(name) Java_dev_domport_SurfaceNative_##name
#define NO_CLASS (void)cls

JNIEXPORT jint JNICALL JNI_METHOD(version)(JNIEnv *env, jclass cls) {
    (void)env; NO_CLASS;
    return (jint)dp_abi_version();
}
JNIEXPORT jlong JNICALL JNI_METHOD(create)(JNIEnv *env, jclass cls, jlong surface,
                                          jfloat width, jfloat height, jfloat scale) {
    (void)env; NO_CLASS;
    if (surface <= 0) return DP_INVALID;
    DpHandle handle = 0;
    DpStatus status = dp_create((uint64_t)surface, (DpViewport){width,height,scale}, &handle);
    if (status != DP_OK) return status;
    if (handle > INT64_MAX) { dp_close(handle); return DP_INTERNAL; }
#if __has_include("domport_text_android.h")
    status = dp_register_android_text(env, handle);
    if (status != DP_OK) { dp_close(handle); return status; }
#endif
    return (jlong)handle;
}
JNIEXPORT jint JNICALL JNI_METHOD(resize)(JNIEnv *env, jclass cls, jlong h,
                                         jfloat width, jfloat height, jfloat scale) {
    (void)env; NO_CLASS;
    return dp_resize(h, (DpViewport){width,height,scale});
}

// Copy before entering JS. No Java arrays are pinned during evaluation.
static int copy_bytes(JNIEnv *env, jbyteArray source, DpBytes *out) {
    if (!source) return DP_INVALID;
    jsize n = (*env)->GetArrayLength(env, source);
    if (n == 0) return DP_OK;
    uint8_t *mem = malloc((size_t)n);
    if (!mem) return DP_INTERNAL;
    (*env)->GetByteArrayRegion(env, source, 0, n, (jbyte *)mem);
    if ((*env)->ExceptionCheck(env)) { free(mem); return DP_INTERNAL; }
    *out = (DpBytes){mem,(size_t)n};
    return DP_OK;
}
JNIEXPORT jlong JNICALL JNI_METHOD(load)(JNIEnv *env, jclass cls, jlong h, jint kind,
                                        jbyteArray content, jbyteArray url) {
    NO_CLASS;
    uint64_t generation = 0;
    DpBytes bytes = {0}, base = {0};
    DpStatus s = copy_bytes(env, content, &bytes);
    if (s == DP_OK) s = copy_bytes(env, url, &base);
    if (s == DP_OK) s = dp_load(h, kind, bytes, base, &generation);
    free((void *)bytes.data);
    free((void *)base.data);
    return s == DP_OK ? (jlong)generation : s;
}
JNIEXPORT jint JNICALL JNI_METHOD(width)(JNIEnv *env, jclass cls, jlong h, jlong generation, jlongArray out) {
    NO_CLASS;
    if (!out || (*env)->GetArrayLength(env, out) != 3) return DP_INVALID;
    DpWidthRead read;
    DpStatus s = dp_last_width_read(h, generation, &read);
    if (s == DP_OK) {
        jlong values[] = {(jlong)read.node_id, (jlong)read.sequence, read.width};
        (*env)->SetLongArrayRegion(env, out, 0, 3, values);
    }
    return s;
}

// Only an internal direct buffer is exposed. Java owns the token until the
// main thread finishes consuming the read-only slice, even for stale views.
JNIEXPORT jobject JNICALL JNI_METHOD(flush)(JNIEnv *env, jclass cls, jlong h, jlongArray out) {
    NO_CLASS;
    if (!out || (*env)->GetArrayLength(env, out) != 2) return NULL;
    DpBuffer buffer = {0};
    DpStatus status = dp_flush(h, &buffer);
    jobject view = NULL;
    if (status == DP_OK) {
        if (buffer.len <= INT_MAX) {
            view = (*env)->NewDirectByteBuffer(env, (void *)buffer.data, (jlong)buffer.len);
        }
        if (!view) status = DP_INTERNAL;
    }
    if (!(*env)->ExceptionCheck(env)) {
        jlong values[] = {status, (jlong)buffer.token};
        (*env)->SetLongArrayRegion(env, out, 0, 2, values);
    }
    if (buffer.token && (!view || (*env)->ExceptionCheck(env))) {
        // DPM1 contains generation and base at offsets 16 and 24. All
        // supported Android ABIs are little-endian. No unaligned reads.
        uint64_t generation, base;
        memcpy(&generation, buffer.data + 16, sizeof(generation));
        memcpy(&base, buffer.data + 24, sizeof(base));
        dp_release_buffer(buffer.token);
        dp_ack(h, generation, base, 0);
        return NULL;
    }
    return view;
}
JNIEXPORT jint JNICALL JNI_METHOD(ack)(JNIEnv *env, jclass cls, jlong h, jlong g, jlong r, jboolean applied) {
    (void)env; NO_CLASS;
    return dp_ack(h, g, r, applied ? 1 : 0);
}
JNIEXPORT jint JNICALL JNI_METHOD(click)(JNIEnv *env, jclass cls, jlong h, jlong surface,
        jlong generation, jlong revision, jlong view, jfloat x, jfloat y, jlong time) {
    (void)env; NO_CLASS;
    return dp_click(h,(DpClick){(uint64_t)surface, (uint64_t)generation, (uint64_t)revision,
        (uint64_t)view, x, y, (uint64_t)time});
}
JNIEXPORT jint JNICALL JNI_METHOD(release)(JNIEnv *env, jclass cls, jlong token) {
    (void)env; NO_CLASS;
    return dp_release_buffer(token);
}
JNIEXPORT jint JNICALL JNI_METHOD(close)(JNIEnv *env, jclass cls, jlong h) {
    (void)env; NO_CLASS;
    return dp_close(h);
}
