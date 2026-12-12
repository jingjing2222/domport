#include <jni.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

int32_t dp_web_scene(const char *request, char *dest, size_t capacity);

JNIEXPORT jbyteArray JNICALL
Java_dev_domport_performance_Bench_wire(JNIEnv *env, jclass type, jbyteArray input) {
    (void)type;
    if (!input) return NULL;
    jsize n = (*env)->GetArrayLength(env, input);
    if (n < 1 || n > 65536) return NULL;
    const size_t capacity = 262144;
    char *bytes = calloc((size_t)n + 1 + capacity, 1);
    if (!bytes) return NULL;
    char *output = bytes + n + 1;
    (*env)->GetByteArrayRegion(env, input, 0, n, (jbyte *)bytes);
    jbyteArray result = NULL;
    if (!(*env)->ExceptionCheck(env) && memchr(bytes, 0, (size_t)n) == NULL &&
            dp_web_scene(bytes, output, capacity) == 0) {
        jsize length = (jsize)strlen(output);
        result = (*env)->NewByteArray(env, length);
        if (result) (*env)->SetByteArrayRegion(env, result, 0, length, (jbyte *)output);
    }
    free(bytes);
    return result;
}
