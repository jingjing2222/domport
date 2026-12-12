#include "domport_jni.h"
#include <string.h>

/* Compile and load the precise JVM binding. This test host never registers a
 * production extension and inspects only the generated registration snapshot. */
JNIEXPORT jboolean JNICALL Java_dev_domport_generated_DomportJni_registerMethods(
    JNIEnv *env, jclass bridge, jlong surface, jlong generation, jobject registry, jobjectArray registered) {
    if (!bridge || !registry || surface != 7 || generation != 3 || !registered) return JNI_FALSE;
    if ((*env)->GetArrayLength(env, registered) != 2) return JNI_FALSE;
    const char *expected[] = {"__dp_domport_android_probe_v1_m1", "__dp_domport_haptics_v1_m1"};
    for (jsize i = 0; i < 2; i++) {
        jobject method = (*env)->GetObjectArrayElement(env, registered, i);
        if (!method) return JNI_FALSE;
        jclass type = (*env)->GetObjectClass(env, method);
        if (!type) return JNI_FALSE;
        jmethodID getter = (*env)->GetMethodID(env, type, "getSlot", "()Ljava/lang/String;");
        if (!getter) return JNI_FALSE;
        jstring slot = (jstring)(*env)->CallObjectMethod(env, method, getter);
        if ((*env)->ExceptionCheck(env) || !slot) return JNI_FALSE;
        const char *bytes = (*env)->GetStringUTFChars(env, slot, NULL);
        if (!bytes) return JNI_FALSE;
        int match = strcmp(bytes, expected[i]) == 0;
        (*env)->ReleaseStringUTFChars(env, slot, bytes);
        (*env)->DeleteLocalRef(env, slot);
        (*env)->DeleteLocalRef(env, type);
        (*env)->DeleteLocalRef(env, method);
        if (!match) return JNI_FALSE;
    }
    return JNI_TRUE;
}
