plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}
val bridgeProbe = providers.gradleProperty("domportBridgeProbe").isPresent
val urlProbe = providers.gradleProperty("domportURLProbe").orNull
android {
    namespace = "dev.domport.example"
    compileSdk = 36
    buildToolsVersion = "36.0.0"
    defaultConfig {
        applicationId = when {
            urlProbe != null -> "dev.domport.urlprobe"
            bridgeProbe -> "dev.domport.bridgeprobe"
            else -> "dev.domport.playground"
        }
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
        when {
            urlProbe != null -> {
                require(!provisional && !bridgeProbe && project.hasProperty("domportRemoteTestCA"))
                require(file(urlProbe).resolve("navigation.json").isFile)
                assets.srcDir(urlProbe)
                java.srcDir("../../tests/url/hosts/android")
            }
            bridgeProbe -> {
                require(!provisional)
                assets.srcDir("../web/assets/extensions")
                java.srcDir("../../platforms/android/runtimeTests/bridge")
            }
            !provisional && runtimeSample.isDirectory -> {
                assets.srcDir("../../platforms/android/runtime/assets")
                java.srcDir(runtimeSample)
            }
            else -> java.srcDir("src/provisional/kotlin")
        }
    }
}
kotlin { jvmToolchain(17) }
dependencies { implementation(project(":domport-android")) }
