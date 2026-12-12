public enum DomportUnavailable: Sendable { case unsupported, incompatible }
public enum DomportDenial: Sendable { case permission, policy }
public enum DomportRegistrationError: Error { case duplicate, testOnly }

public enum NativeResult<T: Sendable>: Sendable {
    case ok(T)
    case unavailable(DomportUnavailable)
    case denied(DomportDenial)
    case cancelled
    case failed(String)

    fileprivate func encoded(_ encode: (T) throws -> DomportValue) -> NativeResult<DomportValue> {
        switch self {
        case .ok(let value):
            do { return .ok(try encode(value)) }
            catch { return .failed("domport.invalid_result") }
        case .unavailable(let reason): return .unavailable(reason)
        case .denied(let reason): return .denied(reason)
        case .cancelled: return .cancelled
        case .failed(let code): return .failed(code)
        }
    }
}

public enum DomportValue: Sendable, Equatable {
    case void
    case null
    case boolean(Bool)
    case number(Double)
    case string(String)
    case array([DomportValue])
    case record([String: DomportValue])
}

private enum DecodeError: Error { case type }

private protocol Wire {
    init(wire: DomportValue) throws
    func encodeWire() throws -> DomportValue
}

extension String: Wire {
    fileprivate init(wire: DomportValue) throws {
        guard case .string(let value) = wire else { throw DecodeError.type }
        self = value
    }
    fileprivate func encodeWire() -> DomportValue { .string(self) }
}

extension Bool: Wire {
    fileprivate init(wire: DomportValue) throws {
        guard case .boolean(let value) = wire else { throw DecodeError.type }
        self = value
    }
    fileprivate func encodeWire() -> DomportValue { .boolean(self) }
}

extension Double: Wire {
    fileprivate init(wire: DomportValue) throws {
        guard case .number(let value) = wire, value.isFinite else { throw DecodeError.type }
        self = value
    }
    fileprivate func encodeWire() throws -> DomportValue {
        guard isFinite else { throw DecodeError.type }
        return .number(self)
    }
}

public enum DomportNull: Sendable { case null }
extension DomportNull: Wire {
    fileprivate init(wire: DomportValue) throws {
        guard case .null = wire else { throw DecodeError.type }
        self = .null
    }
    fileprivate func encodeWire() -> DomportValue { .null }
}

extension Array: Wire where Element: Wire {
    fileprivate init(wire: DomportValue) throws {
        guard case .array(let values) = wire else { throw DecodeError.type }
        self = try values.map { try Element(wire: $0) }
    }
    fileprivate func encodeWire() throws -> DomportValue {
        .array(try map { try $0.encodeWire() })
    }
}

extension Optional: Wire where Wrapped: Wire {
    fileprivate init(wire: DomportValue) throws {
        if case .null = wire { self = nil }
        else { self = try Wrapped(wire: wire) }
    }
    fileprivate func encodeWire() throws -> DomportValue {
        switch self {
        case .some(let value): return try value.encodeWire()
        case .none: return .null
        }
    }
}

private func encode<T: Wire>(_ item: T) throws -> DomportValue {
    try item.encodeWire()
}

private func decode<T: Wire>(_ record: [String: DomportValue], _ name: String, as type: T.Type) throws -> T {
    guard let value = record[name] else { throw DecodeError.type }
    return try T(wire: value)
}

public struct DomportMethodInfo: Sendable {
    public let capability: String
    public let major: UInt32
    public let minor: UInt32
    public let id: UInt32
    public let scope: String
    public let thread: String
    public let testOnly: Bool
}
