#include <jni.h>
#include <limits.h>
#include "domport_pointer.h"

#define JNI_METHOD(name) Java_dev_domport_ScrollNative_##name

JNIEXPORT jint JNICALL JNI_METHOD(enable)(JNIEnv *env, jclass cls, jlong h, jlong generation) {
    (void)env; (void)cls;
    return dp_enable_native_scroll(h, generation);
}
JNIEXPORT jint JNICALL JNI_METHOD(pointer)(JNIEnv *env, jclass cls, jlong h, jlong surface,
        jlong generation, jlong revision, jlong view, jfloat x, jfloat y, jlong time,
        jint pointer, jint phase, jint device, jint buttons, jfloat pressure,
        jfloat width, jfloat height) {
    (void)env; (void)cls;
    DpPointerSample sample = {
        .hit = {surface, generation, revision, view, x, y, time},
        .pointer = pointer, .phase = phase, .device = device, .buttons = buttons,
        .pressure = pressure, .width = width, .height = height
    };
    return dp_pointer(h, sample);
}
JNIEXPORT jint JNICALL JNI_METHOD(position)(JNIEnv *env, jclass cls, jlong h, jlong surface,
        jlong generation, jlong revision, jlong view, jfloat x, jfloat y, jlong time,
        jlong sequence, jboolean finished) {
    (void)env; (void)cls;
    DpScrollSample sample = {
        .position = {surface, generation, revision, view, x, y, time},
        .sequence = sequence, .finished = finished
    };
    return dp_scroll(h, sample);
}
JNIEXPORT jbyteArray JNICALL JNI_METHOD(plan)(JNIEnv *env, jclass cls, jlong h,
        jlong generation, jintArray status) {
    (void)cls;
    if (!status || (*env)->GetArrayLength(env, status) != 1) return NULL;
    DpBuffer lease = {0};
    jint code = dp_input_plan(h, generation, &lease);
    jbyteArray data = NULL;
    if (code == DP_OK) {
        if (lease.data && lease.len <= INT_MAX) {
            data = (*env)->NewByteArray(env, (jsize)lease.len);
            if (data) (*env)->SetByteArrayRegion(env, data, 0, (jsize)lease.len, (const jbyte *)lease.data);
        }
        // Even an allocation failure must release the document's lease.
        code = dp_release_buffer(lease.token);
        if (!data) code = DP_INTERNAL;
    }
    if (!(*env)->ExceptionCheck(env)) (*env)->SetIntArrayRegion(env, status, 0, 1, &code);
    return data;
}
