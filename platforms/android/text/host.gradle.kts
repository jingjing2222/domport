// JNI resolves DomportText.measure by name from the document thread.
extensions.getByName("android").withGroovyBuilder {
    "defaultConfig" { "consumerProguardFiles"("../text/consumer-rules.pro") }
}
