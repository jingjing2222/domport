#include "domport_sources.h"
#include <jni.h>
#include <stdlib.h>

#define APP(name) Java_dev_domport_AppNative_##name

/* Copy the host's UTF-8 bytes before a call that may access the filesystem.
 * No Java array pin or JNI string encoding survives into the document. */
JNIEXPORT jint JNICALL APP(command)(JNIEnv *env, jclass cls, jlong h, jboolean open, jbyteArray payload) {
    (void)cls;
    if (!payload) return DP_INVALID;
    jsize length = (*env)->GetArrayLength(env, payload);
    if (length <= 0 || length > (1 << 20)) return DP_INVALID;
    uint8_t *data = malloc((size_t)length);
    if (!data) return DP_INTERNAL;
    (*env)->GetByteArrayRegion(env, payload, 0, length, (jbyte *)data);
    DpStatus result = DP_INVALID;
    if (!(*env)->ExceptionCheck(env)) {
        DpBytes bytes = {data, (size_t)length};
        uint64_t request = 0;
        result = open ? dp_open_app(h, bytes, &request) : dp_register_app(h, bytes);
    }
    if (!open) {
        volatile uint8_t *p = data;
        for (jsize i = 0; i < length; ++i) p[i] = 0;
    }
    free(data);
    return result;
}

/* DP_EMPTY is an ordinary document. On DP_OK transfer the app ID only,
 * releasing the Rust token on every path, including a failed JNI allocation. */
JNIEXPORT jbyteArray JNICALL APP(owner)(JNIEnv *env, jclass cls, jlong h, jlong generation, jintArray outcome) {
    (void)cls;
    if (!outcome || (*env)->GetArrayLength(env, outcome) != 1) return NULL;
    DpBuffer bytes = {0};
    jint result = dp_app_extension_owner(h, generation, &bytes);
    jbyteArray value = NULL;
    if (result == DP_OK) {
        if (!bytes.token || !bytes.data || bytes.len == 0 || bytes.len > 128) {
            result = DP_INVALID;
        } else {
            value = (*env)->NewByteArray(env, (jsize)bytes.len);
            if (value) (*env)->SetByteArrayRegion(env, value, 0, (jsize)bytes.len, (const jbyte *)bytes.data);
            else result = DP_INTERNAL;
        }
        if (bytes.token && dp_release_buffer(bytes.token) != DP_OK) result = DP_INTERNAL;
    }
    if ((*env)->ExceptionCheck(env)) return NULL;
    (*env)->SetIntArrayRegion(env, outcome, 0, 1, &result);
    return result == DP_OK ? value : NULL;
}

JNIEXPORT jint JNICALL APP(presented)(JNIEnv *env, jclass cls, jlong h, jlong generation,
                                       jlong revision, jlong ns) {
    (void)env;
    (void)cls;
    return dp_app_presented(h, generation, revision, ns, 1);
}

JNIEXPORT jint JNICALL APP(background)(JNIEnv *env, jclass cls, jlong h, jlong generation) {
    (void)env;
    (void)cls;
    return dp_app_background(h, generation);
}
