plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}
val bridgeProbe = providers.gradleProperty("domportBridgeProbe").isPresent
val frameworks = providers.gradleProperty("domportFrameworkFixtures").orNull
val layoutProbe = providers.gradleProperty("domportLayoutProbe").isPresent
val urlProbe = providers.gradleProperty("domportURLProbe").orNull
android {
    namespace = "dev.domport.example"
    compileSdk = 36
    buildToolsVersion = "36.0.0"
    defaultConfig {
        applicationId = when {
            frameworks != null -> "dev.domport.frameworks"
            layoutProbe -> "dev.domport.layoutprobe"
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
            frameworks != null -> {
                require(!provisional && !bridgeProbe && !layoutProbe && file(frameworks).isDirectory)
                assets.srcDir(frameworks)
                java.srcDir("../../tests/frameworks/android/app")
            }
            layoutProbe -> {
                require(!provisional && !bridgeProbe)
                assets.srcDir("../../tests/layout/assets")
                java.srcDir("../../tests/layout/android")
            }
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
    if (layoutProbe) sourceSets.named("debug") {
        manifest.srcFile("../../tests/layout/android/AndroidManifest.xml")
    }
}
kotlin { jvmToolchain(17) }
dependencies { implementation(project(":domport-android")) }
