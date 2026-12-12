
// Appended to the remote JNI translation unit in the test project only.
JNIEXPORT jbyteArray JNICALL REMOTE(observe)(JNIEnv *env, jclass cls, jlong handle, jbyteArray payload) {
    (void)cls;
    if (!payload) return NULL;
    jsize len = (*env)->GetArrayLength(env, payload);
    if (len <= 0 || len > 8192) return NULL;
    uint8_t data[8192];
    (*env)->GetByteArrayRegion(env, payload, 0, len, (jbyte *)data);
    if ((*env)->ExceptionCheck(env)) return NULL;
    DpBuffer output = {0};
    DpBytes input = {data, (size_t)len};
    if (dp_test_observe_remote((DpHandle)handle, input, &output) != DP_OK) return NULL;
    jbyteArray result = NULL;
    if (output.data && output.len > 0 && output.len <= INT32_MAX) {
        result = (*env)->NewByteArray(env, (jsize)output.len);
        if (result) (*env)->SetByteArrayRegion(env, result, 0, (jsize)output.len, (const jbyte *)output.data);
    }
    return dp_release_buffer(output.token) == DP_OK ? result : NULL;
}
