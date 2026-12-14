pluginManagement {
    repositories {
        google()
        mavenCentral()
        gradlePluginPortal()
    }
}
dependencyResolutionManagement {
    repositoriesMode.set(RepositoriesMode.FAIL_ON_PROJECT_REPOS)
    repositories {
        google()
        mavenCentral()
    }
}
rootProject.name = "domport"
include(":domport-android")
project(":domport-android").projectDir = file("host")
include(":playground")
project(":playground").projectDir = file("../../examples/android")
