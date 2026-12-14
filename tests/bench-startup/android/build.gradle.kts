plugins {
    id("com.android.application") version "8.13.2"
    id("com.android.library") version "8.13.2" apply false
    id("org.jetbrains.kotlin.android") version "2.2.0"
}
val work = file(providers.gradleProperty("benchRoot").get())
val uniqueId = providers.gradleProperty("benchId").get()
require(uniqueId.matches(Regex("""dev\.domport\.startup\.r[0-9a-f]{16,64}""")))
require(project.hasProperty("domportProvisional"))
layout.buildDirectory.set(work.resolve("app-build"))
project(":domport-android").layout.buildDirectory.set(work.resolve("sdk-build"))

android {
    namespace = "dev.domport.bench"
    compileSdk = 36
    buildToolsVersion = "36.0.0"
    ndkVersion = "27.1.12297006"
    defaultConfig {
        applicationId = uniqueId
        minSdk = 34
        targetSdk = 36
        versionCode = 1
        versionName = "1"
        ndk { abiFilters += "arm64-v8a" }
    }
    buildTypes.getByName("release") {
        isDebuggable = false
        isMinifyEnabled = false
        // The application is ephemeral, locally signed, and never published.
        signingConfig = signingConfigs.getByName("debug")
    }
    sourceSets.named("main") {
        assets.srcDir(work.resolve("assets"))
        res.srcDir(work.resolve("res"))
        jniLibs.srcDir(work.resolve("libraries"))
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}
kotlin { jvmToolchain(17) }
dependencies {
    implementation(project(":domport-android"))
    testImplementation("junit:junit:4.13.2")
}
