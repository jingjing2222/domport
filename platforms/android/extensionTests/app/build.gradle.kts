plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}
android {
    namespace = "dev.domport.extensiontests"
    compileSdk = 36
    buildToolsVersion = "36.0.0"
    defaultConfig {
        applicationId = "dev.domport.extensiontests"
        minSdk = 24
        targetSdk = 36
        versionCode = 1
        versionName = "0.1"
        resValue("string", "tested_sha", providers.gradleProperty("testedSha").get())
    }
    sourceSets.named("main") { assets.srcDir("../../../../examples/web/assets/extensions") }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}
kotlin { jvmToolchain(17) }
dependencies { implementation(project(":domport-android")) }
