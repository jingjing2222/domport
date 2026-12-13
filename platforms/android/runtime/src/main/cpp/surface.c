#include "domport.h"
#include <jni.h>
#include "domport_extensions.h"
#include "domport_images_android.h"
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
    status = dp_register_android_images(env, handle);
    if (status != DP_OK) { dp_close(handle); return status; }
    return (jlong)handle;
}
JNIEXPORT jbyteArray JNICALL JNI_METHOD(image)(JNIEnv *env,jclass cls,jlong h,jlong generation,jlong key) {
    NO_CLASS;
    return dp_android_image_bytes(env,h,generation,key);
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
#if defined(DP_MOUNT_LANGUAGE_V3)
    DpStatus status = dp_flush_with_language(h, &buffer);
#elif defined(DP_TYPOGRAPHY_V2)
    DpStatus status = dp_flush_with_typography(h, &buffer);
#elif __has_include("domport_text_android.h")
    DpStatus status = dp_flush_with_text_styles(h, &buffer);
#else
    DpStatus status = dp_flush(h, &buffer);
#endif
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
        // All DPM versions store generation and base at offsets 16 and 24. All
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

// Caller-owned trusted configuration. Never interpret the source or its
// manifest as authority to add a native method or elevate a permission.
JNIEXPORT jlong JNICALL JNI_METHOD(loadTrusted)(JNIEnv *env, jclass cls, jlong handle,
        jbyteArray source, jbyteArray requirements, jbyteArray app, jbyteArray origin,
        jbyteArray account, jboolean probes, jintArray methods) {
    NO_CLASS;
    if (!methods) return DP_INVALID;
    jsize n = (*env)->GetArrayLength(env, methods);
    if (n % 4 || n > 8) return DP_INVALID;
    jint fields[8] = {0};
    DpExtensionRegistration registrations[2] = {0};
    if (n) (*env)->GetIntArrayRegion(env, methods, 0, n, fields);
    if ((*env)->ExceptionCheck(env)) return DP_INTERNAL;
    for (jsize i = 0; i < n; i += 4) {
        if (fields[i] != DP_EXT_HAPTICS_SELECTION_CHANGED && fields[i] != DP_EXT_ANDROID_PROBE_PING)
            return DP_DENIED;
        if (fields[i+1] <= 0 || fields[i+2] < 0) return DP_INVALID;
        registrations[i/4] = (DpExtensionRegistration){
            (uint32_t)fields[i], (uint32_t)fields[i+1], (uint32_t)fields[i+2], (uint32_t)fields[i+3]
        };
    }
    jbyteArray input[] = {source, requirements, app, origin, account};
    DpBytes parts[5] = {0};
    uint64_t generation = 0;
    DpStatus status = DP_OK;
    for (int i = 0; i < 5 && status == DP_OK; ++i) status = copy_bytes(env, input[i], &parts[i]);
    if (status == DP_OK) {
        DpExtensionHost host = {parts[2], parts[3], parts[4], DP_EXT_ANDROID, probes ? 1u : 0u,
                                registrations, (size_t)n/4};
        status = dp_load_extension_script(handle, parts[0], parts[1], host, &generation);
    }
    for (int i = 0; i < 5; ++i) free((void *)parts[i].data);
    return status == DP_OK ? (jlong)generation : status;
}
JNIEXPORT jint JNICALL JNI_METHOD(next)(JNIEnv *env, jclass cls, jlong handle,
                                        jlong generation, jlongArray out) {
    NO_CLASS;
    if (!out || (*env)->GetArrayLength(env, out) != 5) return DP_INVALID;
    DpExtensionCall call = {0};
    DpStatus status = dp_extension_next(handle, generation, &call);
    if (status == DP_OK) {
        jlong fields[] = {(jlong)call.surface_id, (jlong)call.generation, (jlong)call.request_id,
                          (jlong)call.grant, call.operation};
        (*env)->SetLongArrayRegion(env, out, 0, 5, fields);
        if ((*env)->ExceptionCheck(env)) {
            dp_extension_cancel(handle, call);
            return DP_INTERNAL;
        }
    }
    return status;
}
JNIEXPORT jint JNICALL JNI_METHOD(complete)(JNIEnv *env, jclass cls, jlong handle,
                                           jlongArray ticket, jint result, jbyteArray data) {
    NO_CLASS;
    if (!ticket || (*env)->GetArrayLength(env, ticket) != 5) return DP_INVALID;
    jlong fields[5];
    (*env)->GetLongArrayRegion(env, ticket, 0, 5, fields);
    if ((*env)->ExceptionCheck(env)) return DP_INTERNAL;
    DpExtensionCall call = {(uint64_t)fields[0], (uint64_t)fields[1], (uint64_t)fields[2],
                            (uint64_t)fields[3], (uint32_t)fields[4]};
    if (result == DP_EXT_RESULT_CANCELLED) return dp_extension_cancel(handle, call);
    DpBytes body = {0};
    DpStatus status = copy_bytes(env, data, &body);
    if (status == DP_OK) status = dp_extension_complete(handle, call, result, body);
    free((void *)body.data);
    return status;
}
JNIEXPORT jint JNICALL JNI_METHOD(access)(JNIEnv *env, jclass cls, jlong handle, jlong generation,
                                         jint op, jint access) {
    (void)env; NO_CLASS;
    return dp_extension_access(handle, generation, op, access);
}
