#ifndef DOMPORT_TEXT_ANDROID_H
#define DOMPORT_TEXT_ANDROID_H
#include <jni.h>
#include <limits.h>
#include "domport_text.h"

/* All callbacks run on the same Java-managed document thread as registration.
 * No local references survive a callback. The JNIEnv remains valid until
 * detach, so close the surface on its owning thread before the thread exits. */
static DpStatus dp_android_measure_text(void *context, DpBytes input, void *sink,
                                        DpTextResult deliver) {
    JNIEnv *env = (JNIEnv *)context;
    if (!env || !deliver || !input.data || input.len > INT_MAX) return DP_INVALID;
    if ((*env)->PushLocalFrame(env, 8) < 0) {
        (*env)->ExceptionClear(env);
        return DP_INTERNAL;
    }
    DpStatus status = DP_INTERNAL;
    jclass cls = (*env)->FindClass(env, "dev/domport/DomportText");
    if (!cls) goto finish;
    jmethodID method = (*env)->GetStaticMethodID(env, cls, "measure", "([B)[B");
    if (!method) goto finish;
    jbyteArray request = (*env)->NewByteArray(env, (jsize)input.len);
    if (!request) goto finish;
    (*env)->SetByteArrayRegion(env, request, 0, (jsize)input.len, (const jbyte *)input.data);
    if ((*env)->ExceptionCheck(env)) goto finish;
    jbyteArray reply = (jbyteArray)(*env)->CallStaticObjectMethod(env, cls, method, request);
    if ((*env)->ExceptionCheck(env) || !reply) goto finish;
    jsize length = (*env)->GetArrayLength(env, reply);
    jbyte *bytes = (*env)->GetByteArrayElements(env, reply, NULL);
    if (!bytes) goto finish;
    status = deliver(sink, (DpBytes){(const uint8_t *)bytes, (size_t)length});
    (*env)->ReleaseByteArrayElements(env, reply, bytes, JNI_ABORT);
finish:
    if ((*env)->ExceptionCheck(env)) (*env)->ExceptionClear(env);
    (*env)->PopLocalFrame(env, NULL);
    return status;
}

static inline DpStatus dp_register_android_text(JNIEnv *env, DpHandle handle) {
    if (!env || !handle) return DP_INVALID;
    jclass cls = (*env)->FindClass(env, "dev/domport/DomportText");
    if (!cls) {
        (*env)->ExceptionClear(env);
        return DP_INCOMPATIBLE;
    }
    jmethodID method = (*env)->GetStaticMethodID(env, cls, "measure", "([B)[B");
    (*env)->DeleteLocalRef(env, cls);
    if (!method) {
        (*env)->ExceptionClear(env);
        return DP_INCOMPATIBLE;
    }
    return dp_set_text_backend(handle, (DpTextBackend){env, dp_android_measure_text});
}
#endif
