plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}
val interactionProbe = providers.gradleProperty("domportInteractionProbe").orNull
val accessibilityProbe = providers.gradleProperty("domportAccessibilityProbe").isPresent
val imeProbe = providers.gradleProperty("domportImeProbe").isPresent
val scrollProbe = providers.gradleProperty("domportScrollProbe").isPresent
val bridgeProbe = providers.gradleProperty("domportBridgeProbe").isPresent
val urlProbe = providers.gradleProperty("domportURLProbe").orNull
val frameworks = providers.gradleProperty("domportFrameworkFixtures").orNull
val layoutProbe = providers.gradleProperty("domportLayoutProbe").isPresent
val lifecycleProbe = providers.gradleProperty("domportLifecycleProbe").orNull
val sourceProbe = providers.gradleProperty("domportSourceProbe").orNull
android {
    namespace = "dev.domport.example"
    compileSdk = 36
    buildToolsVersion = "36.0.0"
    defaultConfig {
        applicationId = when {
            interactionProbe != null -> providers.gradleProperty("domportInteractionId").get().also {
                require(it.matches(Regex("dev[.]domport[.]interaction[.]r[0-9a-f]{32}")))
            }
            sourceProbe != null -> "dev.domport.sourceprobe"
            urlProbe != null -> "dev.domport.urlprobe"
            frameworks != null -> "dev.domport.frameworks"
            accessibilityProbe -> "dev.domport.accessibilityprobe"
            imeProbe -> "dev.domport.imeprobe"
            scrollProbe -> "dev.domport.scrollprobe"
            lifecycleProbe != null -> "dev.domport.lifecycleprobe"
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
        require(listOf(provisional, lifecycleProbe != null, layoutProbe, scrollProbe, frameworks != null,
            urlProbe != null, bridgeProbe, sourceProbe != null, accessibilityProbe, imeProbe,
            interactionProbe != null).count { it } <= 1)
        when {
            interactionProbe != null -> {
                require(!provisional && !bridgeProbe && !imeProbe && !scrollProbe && !accessibilityProbe &&
                    urlProbe == null && frameworks == null && lifecycleProbe == null && !layoutProbe && sourceProbe == null)
                require(file(interactionProbe).resolve("interaction.json").isFile)
                assets.srcDir(interactionProbe)
                java.srcDir("../../tests/e2e/full/interaction/android")
            }
            sourceProbe != null -> {
                require(!provisional && !layoutProbe && !bridgeProbe && urlProbe == null && lifecycleProbe == null &&
                    frameworks == null && !scrollProbe && !imeProbe && !accessibilityProbe)
                require(project.hasProperty("domportRemoteTestCA") && file(sourceProbe).resolve("entry.json").isFile)
                assets.srcDir(sourceProbe)
                java.srcDir("../../tests/ota/source/hosts/android")
            }
            urlProbe != null -> {
                require(frameworks == null && lifecycleProbe == null && !layoutProbe && !accessibilityProbe && !imeProbe && !scrollProbe && !provisional && !bridgeProbe && project.hasProperty("domportRemoteTestCA"))
                require(file(urlProbe).resolve("navigation.json").isFile)
                assets.srcDir(urlProbe)
                java.srcDir("../../tests/url/hosts/android")
            }
            lifecycleProbe != null -> {
                require(project.hasProperty("domportRemoteTestCA"))
                require(file(lifecycleProbe).resolve("lifecycle.json").isFile)
                assets.srcDir(lifecycleProbe)
                java.srcDir("../../tests/lifecycle/android")
            }
            frameworks != null -> {
                require(!provisional && !accessibilityProbe && !imeProbe && !scrollProbe && !bridgeProbe && !layoutProbe && file(frameworks).isDirectory)
                assets.srcDir(frameworks)
                java.srcDir("../../tests/frameworks/android/app")
            }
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
                require(!provisional && !bridgeProbe && !layoutProbe)
                assets.srcDir("../../tests/scroll/assets")
                java.srcDir("../../tests/scroll/android")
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
    if (lifecycleProbe != null) sourceSets.named("debug") {
        manifest.srcFile("../../tests/lifecycle/android/AndroidManifest.xml")
    }
}
kotlin { jvmToolchain(17) }
dependencies { implementation(project(":domport-android")) }
