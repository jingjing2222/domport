package checks

import dev.domport.generated.*

private class Feedback : HapticsSpec {
    var calls = 0
    override fun selectionChanged(): NativeResult<Unit> {
        calls++
        return NativeResult.Ok(Unit)
    }
}

private class Probe : AndroidProbeSpec {
    override fun ping() = NativeResult.Ok("android")
}

private class Echo : RoundTripSpec {
    var calls = 0
    override fun echo(input: RoundTripEnvelope): NativeResult<RoundTripEnvelope> {
        calls++
        return NativeResult.Ok(input)
    }
    override fun measure(input: String, flag: Boolean) =
        NativeResult.Ok(if (flag) Double.POSITIVE_INFINITY else input.length.toDouble())
}

fun main(args: Array<String>) {
    val production = DomportExtensionRegistry()
    check(production.dispatch(DomportMethod.ANDROID_PROBE_PING) ==
        NativeResult.Unavailable(DomportUnavailable.UNSUPPORTED))
    check(runCatching { production.registerAndroidProbe(Probe()) }.isFailure)
    val registry = DomportExtensionRegistry(allowTestProbes = true)
    val feedback = Feedback()
    registry.registerHaptics(feedback)
    registry.registerAndroidProbe(Probe())
    check(runCatching { registry.registerHaptics(feedback) }.isFailure)
    check(registry.registeredMethods == listOf(DomportMethod.ANDROID_PROBE_PING, DomportMethod.HAPTICS_SELECTION_CHANGED))
    check(DomportMethod.ANDROID_PROBE_PING.testOnly)
    check(DomportMethod.HAPTICS_SELECTION_CHANGED.id == 1L)
    repeat(2) {
        check(registry.dispatch(DomportMethod.HAPTICS_SELECTION_CHANGED) == NativeResult.Ok(DomportValue.Void))
    }
    check(registry.dispatch(DomportMethod.HAPTICS_SELECTION_CHANGED, listOf(DomportValue.Null)) ==
        NativeResult.Failed("domport.invalid_arguments"))
    check(feedback.calls == 2)
    check(registry.dispatch(DomportMethod.ANDROID_PROBE_PING) == NativeResult.Ok(DomportValue.StringValue("android")))
    System.load(args.single())
    check(registry.registerWithJni(7L, 3L))
    println("PASS Kotlin and JNI registry " + registry.registeredMethods.map { it.slot })

    val echo = Echo()
    registry.registerRoundTrip(echo)
    val fields = mutableMapOf<String, DomportValue>(
        "id" to DomportValue.StringValue("9007199254740993"),
        "enabled" to DomportValue.BooleanValue(true),
        "phase" to DomportValue.StringValue("승인"),
        "scores" to DomportValue.ArrayValue(listOf(DomportValue.NumberValue(1.25), DomportValue.Null)),
        "special" to DomportValue.Null,
        "records" to DomportValue.ArrayValue(listOf(DomportValue.Record(mapOf(
            "code" to DomportValue.StringValue("한글 🪷"), "count" to DomportValue.NumberValue(-7.5)
        ))))
    )
    for (note in listOf(null, DomportValue.Null, DomportValue.StringValue("memo"))) {
        if (note != null) fields["note"] = note
        val input = DomportValue.Record(fields)
        check(registry.dispatch(DomportMethod.ROUND_TRIP_ECHO, listOf(input)) == NativeResult.Ok(input))
    }
    for ((name, wrong) in mapOf(
        "scores" to DomportValue.ArrayValue(listOf(DomportValue.NumberValue(Double.NaN))),
        "extra" to DomportValue.Null, "phase" to DomportValue.StringValue("unexpected"),
        "id" to DomportValue.NumberValue(2.0)
    )) {
        val invalid = DomportValue.Record(fields + (name to wrong))
        check(registry.dispatch(DomportMethod.ROUND_TRIP_ECHO, listOf(invalid)) ==
            NativeResult.Failed("domport.invalid_arguments"))
    }
    check(echo.calls == 3)
    check(registry.dispatch(DomportMethod.ROUND_TRIP_MEASURE,
        listOf(DomportValue.StringValue("fee"), DomportValue.BooleanValue(true))) ==
        NativeResult.Failed("domport.invalid_result"))
    println("PASS Kotlin record, optional, null, enum and finite-number checks")
}
