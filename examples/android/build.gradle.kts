plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}
val accessibilityProbe = providers.gradleProperty("domportAccessibilityProbe").isPresent
val imeProbe = providers.gradleProperty("domportImeProbe").isPresent
val scrollProbe = providers.gradleProperty("domportScrollProbe").isPresent
val bridgeProbe = providers.gradleProperty("domportBridgeProbe").isPresent
val frameworks = providers.gradleProperty("domportFrameworkFixtures").orNull
val urlProbe = providers.gradleProperty("domportURLProbe").orNull
val layoutProbe = providers.gradleProperty("domportLayoutProbe").isPresent
android {
    namespace = "dev.domport.example"
    compileSdk = 36
    buildToolsVersion = "36.0.0"
    defaultConfig {
        applicationId = when {
            accessibilityProbe -> "dev.domport.accessibilityprobe"
            imeProbe -> "dev.domport.imeprobe"
            scrollProbe -> "dev.domport.scrollprobe"
            frameworks != null -> "dev.domport.frameworks"
            urlProbe != null -> "dev.domport.urlprobe"
            layoutProbe -> "dev.domport.layoutprobe"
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
            accessibilityProbe -> {
                require(!provisional && !imeProbe && !scrollProbe && !bridgeProbe && !layoutProbe && frameworks == null && urlProbe == null)
                assets.srcDir("../../tests/accessibility/assets")
                java.srcDir("../../tests/accessibility/android")
            }
            imeProbe -> {
                require(!provisional && !scrollProbe && !bridgeProbe && !layoutProbe && frameworks == null && urlProbe == null)
                assets.srcDir("../../tests/ime/assets")
                java.srcDir("../../tests/ime/android")
            }
            scrollProbe -> {
                require(!provisional && !bridgeProbe && !layoutProbe && urlProbe == null && frameworks == null)
                assets.srcDir("../../tests/scroll/assets")
                java.srcDir("../../tests/scroll/android")
            }
            frameworks != null -> {
                require(!provisional && !bridgeProbe && !layoutProbe && urlProbe == null && file(frameworks).isDirectory)
                assets.srcDir(frameworks)
                java.srcDir("../../tests/frameworks/android/app")
            }
            urlProbe != null -> {
                require(!provisional && !bridgeProbe && !layoutProbe && project.hasProperty("domportRemoteTestCA"))
                require(file(urlProbe).resolve("navigation.json").isFile)
                assets.srcDir(urlProbe)
                java.srcDir("../../tests/url/hosts/android")
            }
            layoutProbe -> {
                require(!provisional && !bridgeProbe)
                assets.srcDir("../../tests/layout/assets")
                java.srcDir("../../tests/layout/android")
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
