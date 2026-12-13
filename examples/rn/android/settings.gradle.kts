pluginManagement {
    repositories { google(); mavenCentral(); gradlePluginPortal() }
}
dependencyResolutionManagement {
    repositoriesMode.set(RepositoriesMode.FAIL_ON_PROJECT_REPOS)
    repositories {
        google()
        mavenCentral()
        maven("https://repo.reactnative.dev/maven2") {
            content { includeGroup("com.facebook.react"); includeGroup("com.facebook.hermes") }
        }
    }
}
rootProject.name = "DomportReactNative"
include(":domport-android", ":domport-rn", ":application")
project(":domport-android").projectDir = file("../../../platforms/android/host")
project(":domport-rn").projectDir = file("../../../packages/react-native/android")
