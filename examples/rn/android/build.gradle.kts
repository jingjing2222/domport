plugins {
    id("com.android.library") version "8.13.2" apply false
    id("com.android.application") version "8.13.2" apply false
    id("org.jetbrains.kotlin.android") version "2.3.21" apply false
}
val destination = providers.gradleProperty("domportRNOut").get()
subprojects {
    layout.buildDirectory.set(file(destination + "/" + name))
}
