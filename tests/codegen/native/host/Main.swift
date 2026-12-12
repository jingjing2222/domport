@MainActor final class Feedback: HapticsSpec {
    var calls = 0

    func selectionChanged() -> NativeResult<Void> {
        calls += 1
        return .ok(())
    }
}

@MainActor final class Probe: IosProbeSpec {
    func ping() -> NativeResult<String> { .ok("ios") }
}

@MainActor final class Echo: RoundTripSpec {
    var calls = 0

    func echo(input: RoundTripEnvelope) -> NativeResult<RoundTripEnvelope> {
        calls += 1
        return .ok(input)
    }

    func measure(input: String, flag: Bool) -> NativeResult<Double> {
        .ok(flag ? .infinity : Double(input.utf8.count))
    }
}

@main struct Main {
    @MainActor static func main() throws {
        let production = DomportExtensionRegistry()
        guard case .unavailable(.unsupported) = production.dispatch(.iosProbePing) else { fatalError() }
        do {
            try production.registerIosProbe(Probe())
            fatalError("test probe in production")
        } catch DomportRegistrationError.testOnly {}

        let registry = DomportExtensionRegistry(allowTestProbes: true)
        let feedback = Feedback()
        try registry.registerHaptics(feedback)
        try registry.registerIosProbe(Probe())
        precondition(registry.registeredMethods == [.hapticsSelectionChanged, .iosProbePing])
        precondition(DomportMethod.iosProbePing.info.testOnly)
        precondition(DomportMethod.hapticsSelectionChanged.info.id == 1)
        do {
            try registry.registerHaptics(feedback)
            fatalError("duplicate registration")
        } catch DomportRegistrationError.duplicate {}
        for _ in 1...2 {
            guard case .ok(.void) = registry.dispatch(.hapticsSelectionChanged) else { fatalError() }
        }
        guard case .failed("domport.invalid_arguments") =
            registry.dispatch(.hapticsSelectionChanged, arguments: [.null]) else { fatalError() }
        precondition(feedback.calls == 2)
        guard case .ok(.string("ios")) = registry.dispatch(.iosProbePing) else { fatalError() }
        print("PASS Swift registry", registry.registeredMethods.map(\.rawValue))

        let echo = Echo()
        try registry.registerRoundTrip(echo)
        var fields: [String: DomportValue] = [
            "id": .string("9007199254740993"), "enabled": .boolean(true), "phase": .string("승인"),
            "scores": .array([.number(1.25), .null]), "special": .null,
            "records": .array([.record(["code": .string("한글 🪷"), "count": .number(-7.5)])])
        ]
        for note: DomportValue? in [nil, .null, .string("memo")] {
            fields["note"] = note
            let value = DomportValue.record(fields)
            guard case .ok(let output) = registry.dispatch(.roundTripEcho, arguments: [value]),
                  output == value else { fatalError("record round trip") }
        }
        for (name, value) in [("scores", DomportValue.array([.number(.nan)])),
                              ("extra", .null), ("phase", .string("unexpected")), ("id", .number(2))] {
            var invalid = fields
            invalid[name] = value
            guard case .failed("domport.invalid_arguments") =
                registry.dispatch(.roundTripEcho, arguments: [.record(invalid)]) else { fatalError() }
        }
        precondition(echo.calls == 3)
        guard case .failed("domport.invalid_result") =
            registry.dispatch(.roundTripMeasure, arguments: [.string("fee"), .boolean(true)]) else { fatalError() }
        print("PASS Swift record, optional, null, enum and finite-number checks")
    }
}
