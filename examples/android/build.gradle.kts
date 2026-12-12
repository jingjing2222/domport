plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}
android {
    namespace = "dev.domport.example"
    compileSdk = 36
    buildToolsVersion = "36.0.0"
    defaultConfig {
        applicationId = "dev.domport.playground"
        minSdk = 24
        targetSdk = 36
        versionCode = 1
        versionName = "0.1"
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    sourceSets.named("main") {
        assets.srcDir("../../contracts/fixtures")
        val runtimeSample = file("../../platforms/android/runtime/sample")
        val provisional = project.providers.gradleProperty("domportProvisional").isPresent
        if (!provisional) assets.srcDir("../../platforms/android/runtime/assets")
        java.srcDir(if (!provisional && runtimeSample.isDirectory) runtimeSample else file("src/provisional/kotlin"))
    }
}
kotlin { jvmToolchain(17) }
dependencies { implementation(project(":domport-android")) }
