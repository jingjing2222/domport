#include "domport_frameworks.h"
#include <jni.h>
#include <limits.h>
#include <pthread.h>

#define JNI_METHOD(name) Java_dev_domport_SurfaceNative_##name

JNIEXPORT jlong JNICALL JNI_METHOD(frameworkLoad)(JNIEnv *env, jclass cls, jlong handle,
                                                  jbyteArray input) {
    (void)cls;
    if (!input || handle <= 0) return DP_INVALID;
    jsize len = (*env)->GetArrayLength(env, input);
    jbyte *bytes = (*env)->GetByteArrayElements(env, input, NULL);
    if (!bytes) return DP_INVALID;
    uint64_t generation = 0;
    DpStatus status = dp_framework_load(handle, (DpBytes){ (const uint8_t *)bytes, (size_t)len },
                                        &generation);
    (*env)->ReleaseByteArrayElements(env, input, bytes, JNI_ABORT);
    return status == DP_OK ? (jlong)generation : status;
}

JNIEXPORT jbyteArray JNICALL JNI_METHOD(frameworkInspect)(JNIEnv *env, jclass cls,
                                                          jlong handle, jlong generation,
                                                          jbyteArray editor) {
    (void)cls;
    if (!editor || handle <= 0 || generation <= 0) return NULL;
    jsize len = (*env)->GetArrayLength(env, editor);
    jbyte *bytes = len ? (*env)->GetByteArrayElements(env, editor, NULL) : NULL;
    if (len && !bytes) return NULL;
    DpBuffer lease = {0};
    DpStatus status = dp_framework_inspect(handle, generation,
        (DpBytes){ (const uint8_t *)bytes, (size_t)len }, &lease);
    if (bytes) (*env)->ReleaseByteArrayElements(env, editor, bytes, JNI_ABORT);
    if (status != DP_OK) return NULL;
    jbyteArray result = lease.len <= INT_MAX ? (*env)->NewByteArray(env, (jsize)lease.len) : NULL;
    if (result) (*env)->SetByteArrayRegion(env, result, 0, (jsize)lease.len, (const jbyte *)lease.data);
    return dp_release_buffer(lease.token) == DP_OK ? result : NULL;
}

JNIEXPORT jlong JNICALL JNI_METHOD(frameworkStack)(JNIEnv *env, jclass cls) {
    (void)env;
    (void)cls;
    pthread_attr_t attr;
    if (pthread_getattr_np(pthread_self(), &attr)) return 0;
    size_t size = 0;
    int status = pthread_attr_getstacksize(&attr, &size);
    pthread_attr_destroy(&attr);
    return status ? 0 : (jlong)size;
}
