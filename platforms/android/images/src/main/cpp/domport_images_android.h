#ifndef DOMPORT_IMAGES_ANDROID_H
#define DOMPORT_IMAGES_ANDROID_H
#include <jni.h>
#include "domport_images.h"

/* Registration is tied to the document HandlerThread. The JNIEnv is used
 * only while attached on that thread, and local references never escape. */
static DpStatus dp_android_inspect_image(void *context, DpBytes input, DpImageSize *out) {
    JNIEnv *env = (JNIEnv *)context;
    if (!env || !input.data || input.len == 0 || input.len > (8u << 20) || !out) return DP_INVALID;
    if ((*env)->PushLocalFrame(env, 4) < 0) {
        (*env)->ExceptionClear(env);
        return DP_INTERNAL;
    }
    DpStatus status = DP_INTERNAL;
    jclass cls = (*env)->FindClass(env, "dev/domport/DomportImages");
    if (!cls) goto finish;
    jmethodID method = (*env)->GetStaticMethodID(env, cls, "inspect", "([B)J");
    if (!method) goto finish;
    jbyteArray request = (*env)->NewByteArray(env, (jsize)input.len);
    if (!request) goto finish;
    (*env)->SetByteArrayRegion(env, request, 0, (jsize)input.len, (const jbyte *)input.data);
    if ((*env)->ExceptionCheck(env)) goto finish;
    jlong dimensions = (*env)->CallStaticLongMethod(env, cls, method, request);
    if ((*env)->ExceptionCheck(env)) goto finish;
    out->width = (uint32_t)((uint64_t)dimensions >> 32);
    out->height = (uint32_t)dimensions;
    status = dimensions ? DP_OK : DP_INVALID;
finish:
    if ((*env)->ExceptionCheck(env)) (*env)->ExceptionClear(env);
    (*env)->PopLocalFrame(env,NULL);
    return status;
}

static inline DpStatus dp_register_android_images(JNIEnv *env,DpHandle handle) {
    if (!env || !handle) return DP_INVALID;
    jclass cls = (*env)->FindClass(env, "dev/domport/DomportImages");
    if (!cls) {
        (*env)->ExceptionClear(env);
        return DP_INCOMPATIBLE;
    }
    jmethodID method = (*env)->GetStaticMethodID(env, cls, "inspect", "([B)J");
    (*env)->DeleteLocalRef(env,cls);
    if (!method) {
        (*env)->ExceptionClear(env);
        return DP_INCOMPATIBLE;
    }
    DpStatus status = dp_enable_layout(handle,(DpImageBackend){env,dp_android_inspect_image});
    return status == DP_OK ? dp_enable_clipping(handle) : status;
}

/* On every successful lease the release follows the copy, including OOM. */
static inline jbyteArray dp_android_image_bytes(JNIEnv *env,DpHandle handle,uint64_t generation,uint64_t key) {
    DpBuffer image = {0};
    if (dp_image_bytes(handle,generation,key,&image)!=DP_OK) return NULL;
    jbyteArray array = NULL;
    if (image.len > 0 && image.len <= (8u << 20)) {
        array=(*env)->NewByteArray(env,(jsize)image.len);
        if (array) (*env)->SetByteArrayRegion(env,array,0,(jsize)image.len,(const jbyte *)image.data);
    }
    dp_release_buffer(image.token);
    return array;
}
#endif
