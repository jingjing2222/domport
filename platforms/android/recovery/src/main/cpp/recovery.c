#include "domport_recovery.h"
#include <jni.h>
#include <stdlib.h>

#define SERVICE(name) Java_dev_domport_RecoveryNative_##name

// The document owns one JVM thread for the entire surface lifetime.
typedef struct {
    JNIEnv *env;
    jobject sink;
    jmethodID record;
} MarkerSink;
static void release_marker(void *opaque) {
    MarkerSink *sink = opaque;
    (*sink->env)->DeleteGlobalRef(sink->env, sink->sink);
    free(sink);
}
static jbyteArray array(JNIEnv *env, const uint8_t *bytes, size_t length) {
    if (length > INT32_MAX) return NULL;
    jbyteArray result = (*env)->NewByteArray(env, (jsize)length);
    if (result && length > 0) {
        (*env)->SetByteArrayRegion(env, result, 0, (jsize)length, (const jbyte *)bytes);
    }
    return result;
}
static DpStatus notify(void *opaque, uint64_t surface, uint64_t generation, DpBytes app, DpBytes ticket) {
    MarkerSink *sink = opaque;
    JNIEnv *env = sink->env;
    jbyteArray name = array(env, app.data, app.len);
    jbyteArray value = (*env)->ExceptionCheck(env) ? NULL : array(env, ticket.data, ticket.len);
    jboolean ok = JNI_FALSE;
    if (name && value && !(*env)->ExceptionCheck(env)) {
        ok = (*env)->CallBooleanMethod(env, sink->sink, sink->record,
            (jlong)surface, (jlong)generation, name, value);
    }
    if ((*env)->ExceptionCheck(env)) {
        (*env)->ExceptionClear(env);
        ok = JNI_FALSE;
    }
    if (name) (*env)->DeleteLocalRef(env, name);
    if (value) (*env)->DeleteLocalRef(env, value);
    return ok ? DP_OK : DP_IO;
}
JNIEXPORT jint JNICALL SERVICE(observe)(JNIEnv *env, jclass cls, jlong handle, jobject observer) {
    (void)cls;
    if (!observer) return dp_recovery_observe(handle, (DpRecoveryObserver){0});
    jclass type = (*env)->GetObjectClass(env, observer);
    if (!type) return DP_INVALID;
    jmethodID method = (*env)->GetMethodID(env, type, "record", "(JJ[B[B)Z");
    (*env)->DeleteLocalRef(env, type);
    if (!method) return DP_INVALID;
    MarkerSink *sink = malloc(sizeof(*sink));
    if (!sink) return DP_INTERNAL;
    *sink = (MarkerSink){env, (*env)->NewGlobalRef(env, observer), method};
    if (!sink->sink) { free(sink); return DP_INTERNAL; }
    DpStatus status = dp_recovery_observe(handle, (DpRecoveryObserver){sink, notify, release_marker});
    if (status != DP_OK) release_marker(sink);
    return status;
}
static int copy(JNIEnv *env, jbyteArray src, uint8_t *dest, jsize limit) {
    if (!src) return 0;
    jsize n = (*env)->GetArrayLength(env, src);
    if (n <= 0 || n > limit) return 0;
    (*env)->GetByteArrayRegion(env, src, 0, n, (jbyte *)dest);
    return (*env)->ExceptionCheck(env) ? 0 : n;
}
JNIEXPORT jint JNICALL SERVICE(crash)(JNIEnv *env, jclass cls, jlong handle, jbyteArray app, jbyteArray ticket) {
    (void)cls;
    uint8_t name[128], token[64];
    int n = copy(env, app, name, sizeof(name));
    if (!n || copy(env, ticket, token, sizeof(token)) != 64) return DP_INVALID;
    return dp_recovery_crash(handle, (DpBytes){name, (size_t)n}, (DpBytes){token, 64});
}
JNIEXPORT jbyteArray JNICALL SERVICE(history)(JNIEnv *env, jclass cls, jlong handle, jbyteArray app) {
    (void)cls;
    uint8_t name[128];
    int n = copy(env, app, name, sizeof(name));
    DpBuffer buffer = {0};
    if (!n || dp_recovery_history(handle, (DpBytes){name, (size_t)n}, &buffer) != DP_OK) return NULL;
    jbyteArray result = array(env, buffer.data, buffer.len);
    dp_release_buffer(buffer.token);
    return result;
}
JNIEXPORT jint JNICALL SERVICE(background)(JNIEnv *env, jclass cls, jlong handle, jlong generation) {
    (void)env; (void)cls;
    return dp_recovery_background(handle, generation);
}
