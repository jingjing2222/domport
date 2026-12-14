plugins {
    id("com.android.library")
    id("org.jetbrains.kotlin.android")
}

group = "dev.domport"

android {
    namespace = "dev.domport"
    compileSdk = 36
    buildToolsVersion = "36.0.0"
    ndkVersion = "27.1.12297006"

    defaultConfig {
        minSdk = 24
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}

kotlin {
    jvmToolchain(17)
}

dependencies {
    testImplementation("junit:junit:4.13.2")
}

// Each adapter owns an independent source directory. The native runtime may
// provide its own packaging configuration when the real binary is linked.
android.sourceSets.named("main") {
    if (project.hasProperty("domportImeProbe")) {
        java.srcDir("../../../tests/ime/viewport")
    }
    if (project.hasProperty("domportRecoveryProbe")) {
        require(project.hasProperty("domportRemoteTestCA"))
        java.srcDir("../../../tests/ota/activation/probe")
    }
    for (component in listOf("runtime", "extensions", "text", "images", "scroll",
        "editing", "accessibility", "remote", "appsource", "recovery")) {
        java.srcDir("../$component/src/main/kotlin")
        jniLibs.srcDir("../$component/src/main/jniLibs")
    }
}
for (component in listOf("runtime", "extensions", "text", "images", "scroll",
    "editing", "accessibility", "remote", "appsource", "recovery")) {
    val script = file("../$component/host.gradle.kts")
    if (script.isFile) apply(from = script)
}
