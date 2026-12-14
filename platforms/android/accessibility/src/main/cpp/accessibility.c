#include <jni.h>
#include <limits.h>
#include "domport_accessibility.h"

#define JNI_METHOD(name) Java_dev_domport_AccessibilityNative_##name

JNIEXPORT jint JNICALL JNI_METHOD(action)(JNIEnv *env, jclass cls, jlong handle, jlong surface,
        jlong generation, jlong revision, jlong sequence, jlong node, jlong time, jint action) {
    (void)env; (void)cls;
    DpAccessibilityAction request = {
        .surface_id = surface, .generation = generation, .revision = revision,
        .sequence = sequence, .node_id = node, .monotonic_ns = time, .action = action
    };
    return dp_accessibility_action(handle, request);
}

JNIEXPORT jbyteArray JNICALL JNI_METHOD(plan)(JNIEnv *env, jclass cls, jlong handle,
        jlong generation, jintArray status) {
    (void)cls;
    if (!status || (*env)->GetArrayLength(env, status) != 1) return NULL;
    DpBuffer lease = {0};
    jint code = dp_accessibility_plan(handle, generation, &lease);
    jbyteArray data = NULL;
    if (code == DP_OK) {
        if (lease.data && lease.len <= INT_MAX) {
            data = (*env)->NewByteArray(env, (jsize)lease.len);
            if (data) (*env)->SetByteArrayRegion(env, data, 0, (jsize)lease.len, (const jbyte *)lease.data);
        }
        code = dp_release_buffer(lease.token);
        if (!data) code = DP_INTERNAL;
    }
    if (!(*env)->ExceptionCheck(env)) (*env)->SetIntArrayRegion(env, status, 0, 1, &code);
    return data;
}
