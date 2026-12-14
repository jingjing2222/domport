plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}
val recovery = providers.gradleProperty("domportRecoveryProbe").isPresent
android {
    namespace = "dev.domport.example"
    compileSdk = 36
    ndkVersion = "29.0.14206865"
    buildFeatures { prefab = true }
    externalNativeBuild {
        cmake {
            path = file("CMakeLists.txt")
            version = "3.22.1"
            buildStagingDirectory = file(providers.gradleProperty("domportRNOut").get() + "/cmake")
        }
    }
    buildToolsVersion = "36.0.0"
    defaultConfig {
        applicationId = providers.gradleProperty("domportPackage").get()
        manifestPlaceholders["documentApplication"] =
            if (recovery) "dev.domport.example.ActivationApplication" else "dev.domport.example.DomportApplication"
        minSdk = 24
        targetSdk = 36
        versionCode = 1
        versionName = "0.1"
        externalNativeBuild { cmake { arguments += "-DANDROID_STL=c++_shared" } }
        ndk { abiFilters += providers.gradleProperty("domportAbi").get() }
    }
    buildTypes.named("release") {
        isDebuggable = true
        signingConfig = signingConfigs.getByName("debug")
        isMinifyEnabled = false
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    sourceSets.named("main") {
        assets.srcDir(providers.gradleProperty("domportAssets").get())
        if (recovery) {
            require(project.hasProperty("domportRemoteTestCA"))
            java.srcDir("../../../../integrations/ota/android")
            java.srcDir("../../../../tests/ota/activation/android")
        }
    }
    packaging { jniLibs.pickFirsts += "**/libc++_shared.so" }
}
kotlin { jvmToolchain(17) }
dependencies {
    implementation(project(":domport-rn"))
    implementation("com.facebook.react:react-android:0.89.0")
    implementation("com.facebook.hermes:hermes-android:260318099.0.9")
}
