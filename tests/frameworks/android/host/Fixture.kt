package dev.domport

/** Installed exclusively in the W06 fixture SDK variant. */
fun NativeRuntime.loadFrameworkFixture(bytes: ByteArray) = loadFixture(bytes)
fun NativeRuntime.inspectFramework(generation: Long, editor: String = "") = inspectFixture(generation, editor)
