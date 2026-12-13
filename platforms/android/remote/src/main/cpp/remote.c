#include "domport_remote.h"
#include <jni.h>
#include <limits.h>
#include <stdlib.h>

#define REMOTE(name) Java_dev_domport_RemoteNative_##name

JNIEXPORT jint JNICALL REMOTE(command)(JNIEnv *env, jclass cls, jlong h, jint op, jbyteArray payload) {
    (void)cls;
    uint64_t request = 0;
    switch (op) {
        case 2: return dp_back(h, &request);
        case 3: return dp_forward(h, &request);
        case 4: return dp_retry(h, &request);
        case 5: return dp_cancel(h, 0);
        default: break;
    }
    if (!payload || (op != 0 && op != 1)) return DP_INVALID;
    jsize len = (*env)->GetArrayLength(env, payload);
    if (len <= 0) return DP_INVALID;
    uint8_t *data = malloc((size_t)len);
    if (!data) return DP_INTERNAL;
    (*env)->GetByteArrayRegion(env, payload, 0, len, (jbyte *)data);
    DpStatus status = DP_INVALID;
    if (!(*env)->ExceptionCheck(env)) {
        DpBytes bytes = {data,(size_t)len};
        status = op == 0 ? dp_configure_remote(h, bytes) : dp_load_url(h, bytes, &request);
    }
    free(data);
    return status;
}

JNIEXPORT jbyteArray JNICALL REMOTE(step)(JNIEnv *env, jclass cls, jlong h, jlong now, jlongArray fields) {
    (void)cls;
    if (!fields || (*env)->GetArrayLength(env, fields) != 9) return NULL;
    DpRemoteEvent event = {0};
    DpCachedViews views = {0};
    DpStatus status = dp_remote_step_with_cache(h, (uint64_t)now, &event, &views);
    jbyteArray url = NULL;
    if (event.url.token) {
        if (!event.url.data || event.url.len > INT32_MAX) status = DP_INVALID;
        if (status == DP_OK) {
            url = (*env)->NewByteArray(env, (jsize)event.url.len);
            if (url) {
                (*env)->SetByteArrayRegion(env, url, 0, (jsize)event.url.len, (const jbyte *)event.url.data);
            } else status = DP_INTERNAL;
        }
        DpStatus released = dp_release_buffer(event.url.token);
        if (released != DP_OK) status = released;
    }
    jlong result[] = {status, (jlong)event.request, (jlong)event.generation, event.kind,
                      event.http_status, event.active, event.work, (jlong)views.park, (jlong)views.restore};
    if (!(*env)->ExceptionCheck(env)) (*env)->SetLongArrayRegion(env, fields, 0, 9, result);
    return url;
}
