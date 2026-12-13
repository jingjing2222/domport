#include <DefaultTurboModuleManagerDelegate.h>
#include <FBReactNativeSpec.h>
#include <fbjni/fbjni.h>

// This example uses only RN's own TurboModules. The document is registered as
// a ViewManager in DomportPackage and has no JS-accessible application module.
JNIEXPORT jint JNICALL JNI_OnLoad(JavaVM* vm, void*) {
    return facebook::jni::initialize(vm, [] {
        facebook::react::DefaultTurboModuleManagerDelegate::javaModuleProvider =
            facebook::react::FBReactNativeSpec_ModuleProvider;
    });
}
