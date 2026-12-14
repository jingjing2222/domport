pluginManagement {
    repositories {
        google()
        mavenCentral()
        gradlePluginPortal()
    }
}
dependencyResolutionManagement {
    repositoriesMode.set(RepositoriesMode.FAIL_ON_PROJECT_REPOS)
    repositories { google(); mavenCentral() }
}
rootProject.name = "performance"
include(":domport-android")
project(":domport-android").projectDir = file(providers.gradleProperty("benchRoot").get()).resolve("sdk/platforms/android/host")
