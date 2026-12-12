// Keep the host source set independent of native toolchain configuration.
if (!providers.gradleProperty("domportProvisional").isPresent) {
    apply(from = file("../runtime/packaging.gradle"))
}
