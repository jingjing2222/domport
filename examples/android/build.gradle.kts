plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}
val accessibilityProbe = providers.gradleProperty("domportAccessibilityProbe").isPresent
val imeProbe = providers.gradleProperty("domportImeProbe").isPresent
val scrollProbe = providers.gradleProperty("domportScrollProbe").isPresent
val bridgeProbe = providers.gradleProperty("domportBridgeProbe").isPresent
val frameworks = providers.gradleProperty("domportFrameworkFixtures").orNull
val layoutProbe = providers.gradleProperty("domportLayoutProbe").isPresent
val lifecycleProbe = providers.gradleProperty("domportLifecycleProbe").orNull
val urlProbe = providers.gradleProperty("domportURLProbe").orNull
val sourceProbe = providers.gradleProperty("domportSourceProbe").orNull
android {
    namespace = "dev.domport.example"
    compileSdk = 36
    buildToolsVersion = "36.0.0"
    defaultConfig {
        applicationId = when {
            accessibilityProbe -> "dev.domport.accessibilityprobe"
            imeProbe -> "dev.domport.imeprobe"
            sourceProbe != null -> "dev.domport.sourceprobe"
            lifecycleProbe != null -> "dev.domport.lifecycleprobe"
            scrollProbe -> "dev.domport.scrollprobe"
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
        require(listOf(provisional, lifecycleProbe != null, layoutProbe, scrollProbe, frameworks != null,
            urlProbe != null, bridgeProbe, imeProbe, accessibilityProbe, sourceProbe != null).count { it } <= 1)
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
            sourceProbe != null -> {
                require(!provisional && !layoutProbe && !bridgeProbe && urlProbe == null && lifecycleProbe == null)
                require(project.hasProperty("domportRemoteTestCA") && file(sourceProbe).resolve("entry.json").isFile)
                assets.srcDir(sourceProbe)
                java.srcDir("../../tests/ota/source/hosts/android")
            }
            lifecycleProbe != null -> {
                require(!provisional && !layoutProbe && !bridgeProbe && urlProbe == null && project.hasProperty("domportRemoteTestCA"))
                require(file(lifecycleProbe).resolve("lifecycle.json").isFile)
                assets.srcDir(lifecycleProbe)
                java.srcDir("../../tests/lifecycle/android")
            }
            layoutProbe -> {
                require(!provisional && !bridgeProbe && urlProbe == null)
                assets.srcDir("../../tests/layout/assets")
                java.srcDir("../../tests/layout/android")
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
    if (lifecycleProbe != null) sourceSets.named("debug") {
        manifest.srcFile("../../tests/lifecycle/android/AndroidManifest.xml")
    }
}
kotlin { jvmToolchain(17) }
dependencies { implementation(project(":domport-android")) }
