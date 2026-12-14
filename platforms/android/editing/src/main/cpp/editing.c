#include <jni.h>
#include <limits.h>
#include <stdlib.h>
#include "domport_forms.h"

#define JNI_METHOD(name) Java_dev_domport_EditorNative_##name

JNIEXPORT jint JNICALL JNI_METHOD(edit)(JNIEnv *env, jclass cls, jlong h, jlong surface,
        jlong generation, jlong revision, jlong view, jlong time, jlong sequence,
        jlong based_on, jint intent, jint start, jint end, jboolean backward,
        jint marked_start, jint marked_end, jbyteArray value) {
    (void)cls;
    if (!value) return DP_INVALID;
    jsize len = (*env)->GetArrayLength(env, value);
    if (len < 0 || len > (1 << 20)) return DP_INVALID;
    // QuickJS can re-enter native text measurement. Never pin the Java heap
    // or pass a modified-UTF-8 string while the document is executing.
    uint8_t *bytes = len ? malloc((size_t)len) : NULL;
    if (len) {
        if (!bytes) return DP_INTERNAL;
        (*env)->GetByteArrayRegion(env, value, 0, len, (jbyte *)bytes);
        if ((*env)->ExceptionCheck(env)) {
            free(bytes);
            return DP_INVALID;
        }
    }
    DpEdit edit = {
        .source = {surface, generation, revision, view, 0, 0, time},
        .sequence = sequence, .based_on = based_on, .intent = intent,
        .selection_start = start, .selection_end = end, .backward = backward,
        .marked_start = marked_start, .marked_end = marked_end,
        .value = {bytes, (size_t)len}
    };
    DpStatus status = dp_edit(h, edit);
    free(bytes);
    return status;
}

JNIEXPORT jbyteArray JNICALL JNI_METHOD(plan)(JNIEnv *env, jclass cls, jlong h,
        jlong generation, jintArray status) {
    (void)cls;
    if (!status || (*env)->GetArrayLength(env, status) != 1) return NULL;
    DpBuffer lease = {0};
    jint code = dp_editor_plan(h, generation, &lease);
    jbyteArray bytes = NULL;
    if (code == DP_OK) {
        if (lease.data && lease.len <= INT_MAX) {
            bytes = (*env)->NewByteArray(env, (jsize)lease.len);
            if (bytes) (*env)->SetByteArrayRegion(env, bytes, 0, (jsize)lease.len, (const jbyte *)lease.data);
        }
        code = dp_release_buffer(lease.token);
        if (!bytes) code = DP_INTERNAL;
    }
    if (!(*env)->ExceptionCheck(env)) (*env)->SetIntArrayRegion(env, status, 0, 1, &code);
    return bytes;
}
