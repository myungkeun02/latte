import Foundation

/// Any JSON value. Used for server-drawn screens and fields the app only passes through.
public enum JSONValue: Codable, Hashable, Sendable {
    case null
    case bool(Bool)
    case number(Double)
    case string(String)
    case array([JSONValue])
    case object([String: JSONValue])

    public init(from decoder: Decoder) throws {
        let c = try decoder.singleValueContainer()
        if c.decodeNil() { self = .null }
        else if let b = try? c.decode(Bool.self) { self = .bool(b) }
        else if let n = try? c.decode(Double.self) { self = .number(n) }
        else if let s = try? c.decode(String.self) { self = .string(s) }
        else if let a = try? c.decode([JSONValue].self) { self = .array(a) }
        else { self = .object(try c.decode([String: JSONValue].self)) }
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.singleValueContainer()
        switch self {
        case .null: try c.encodeNil()
        case .bool(let b): try c.encode(b)
        case .number(let n): try c.encode(n)
        case .string(let s): try c.encode(s)
        case .array(let a): try c.encode(a)
        case .object(let o): try c.encode(o)
        }
    }

    public subscript(key: String) -> JSONValue? {
        if case .object(let o) = self { return o[key] }
        return nil
    }

    public var string: String? {
        switch self {
        case .string(let s): s
        case .number(let n): n.rounded() == n ? String(Int(n)) : String(n)
        case .bool(let b): b ? "true" : "false"
        default: nil
        }
    }
    public var double: Double? {
        switch self {
        case .number(let n): n
        case .string(let s): Double(s)
        default: nil
        }
    }
    public var int: Int? { double.map { Int($0) } }
    public var bool: Bool? { if case .bool(let b) = self { return b }; return nil }
    public var array: [JSONValue] { if case .array(let a) = self { return a }; return [] }
    public var object: [String: JSONValue] { if case .object(let o) = self { return o }; return [:] }
}

extension JSONValue: ExpressibleByStringLiteral, ExpressibleByBooleanLiteral, ExpressibleByIntegerLiteral, ExpressibleByDictionaryLiteral, ExpressibleByArrayLiteral {
    public init(stringLiteral value: String) { self = .string(value) }
    public init(booleanLiteral value: Bool) { self = .bool(value) }
    public init(integerLiteral value: Int) { self = .number(Double(value)) }
    public init(dictionaryLiteral elements: (String, JSONValue)...) { self = .object(Dictionary(elements, uniquingKeysWith: { $1 })) }
    public init(arrayLiteral elements: JSONValue...) { self = .array(elements) }
}

public enum AXJSON {
    private static let isoFractionalStyle = Date.ISO8601FormatStyle(includingFractionalSeconds: true)
    private static let isoStyle = Date.ISO8601FormatStyle(includingFractionalSeconds: false)

    private static let formatterLock = NSLock()
    nonisolated(unsafe) private static let isoFractionalFormatter: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f
    }()
    nonisolated(unsafe) private static let isoBasicFormatter: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime]
        return f
    }()
    private static let localMinuteFormatter: DateFormatter = {
        let df = DateFormatter()
        df.locale = Locale(identifier: "en_US_POSIX")
        df.timeZone = TimeZone(identifier: "Asia/Seoul")
        df.dateFormat = "yyyy-MM-dd'T'HH:mm"
        return df
    }()
    private static let localDayFormatter: DateFormatter = {
        let df = DateFormatter()
        df.locale = Locale(identifier: "en_US_POSIX")
        df.timeZone = TimeZone(identifier: "Asia/Seoul")
        df.dateFormat = "yyyy-MM-dd"
        return df
    }()

    /// ISO 8601 with or without fractional seconds, plus plain dates (yyyy-MM-dd).
    public static func parseDate(_ s: String) -> Date? {
        if let d = try? Date(s, strategy: isoFractionalStyle) { return d }
        if let d = try? Date(s, strategy: isoStyle) { return d }
        return formatterLock.withLock {
            if let d = isoFractionalFormatter.date(from: s) { return d }
            if let d = isoBasicFormatter.date(from: s) { return d }
            if let d = localMinuteFormatter.date(from: s) { return d }
            if let d = localDayFormatter.date(from: s) { return d }
            return nil
        }
    }

    public static let decoder: JSONDecoder = {
        let d = JSONDecoder()
        d.dateDecodingStrategy = .custom { dec in
            let c = try dec.singleValueContainer()
            if let n = try? c.decode(Double.self) { return Date(timeIntervalSince1970: n > 1e12 ? n / 1000 : n) }
            let s = try c.decode(String.self)
            if let date = parseDate(s) { return date }
            throw DecodingError.dataCorruptedError(in: c, debugDescription: "bad date \(s)")
        }
        return d
    }()

    public static let encoder: JSONEncoder = {
        let e = JSONEncoder()
        e.dateEncodingStrategy = .iso8601
        return e
    }()
}

/// Decodes to nil instead of failing the whole payload when one field has an unexpected shape.
@propertyWrapper
public struct Lenient<T: Codable & Sendable & Hashable>: Codable, Sendable, Hashable {
    public var wrappedValue: T?
    public init(wrappedValue: T?) { self.wrappedValue = wrappedValue }
    public init(from decoder: Decoder) throws {
        wrappedValue = try? decoder.singleValueContainer().decode(T.self)
    }
    public func encode(to encoder: Encoder) throws {
        var c = encoder.singleValueContainer()
        try c.encode(wrappedValue)
    }
}

extension KeyedDecodingContainer {
    public func decode<T>(_ type: Lenient<T>.Type, forKey key: Key) throws -> Lenient<T> {
        (try? decodeIfPresent(type, forKey: key)) ?? Lenient(wrappedValue: nil)
    }

    func decodeLossy<T: Decodable>(_ key: Key) -> T? { try? decodeIfPresent(T.self, forKey: key) }
    func decodeLossy<T: Decodable>(_ key: Key, default fallback: T) -> T { (try? decodeIfPresent(T.self, forKey: key)) ?? fallback }
    func decodeString(_ key: Key, default fallback: String = "") -> String { decodeLossy(key, default: fallback) }
    func decodeInt(_ key: Key, default fallback: Int = 0) -> Int { decodeLossy(key, default: fallback) }
    func decodeBool(_ key: Key, default fallback: Bool = false) -> Bool { decodeLossy(key, default: fallback) }

    func decodeDate(_ key: Key) -> Date? {
        if let d: Date = decodeLossy(key) { return d }
        return (decodeLossy(key) as String?).flatMap(AXJSON.parseDate)
    }

    func decodeEpochOrISODate(_ key: Key) -> Date? {
        if let n: Double = decodeLossy(key) {
            return (n.isFinite && n > 0) ? Date(timeIntervalSince1970: n > 1e12 ? n / 1000.0 : n) : nil
        }
        return (decodeLossy(key) as String?).flatMap(AXJSON.parseDate)
    }
}

extension JSONValue {
    func decode<T: Decodable>(_ type: T.Type = T.self) -> T? {
        guard let data = try? JSONEncoder().encode(self) else { return nil }
        return try? AXJSON.decoder.decode(type, from: data)
    }
    var nonEmptyString: String? { string.flatMap { $0.isEmpty ? nil : $0 } }
    var date: Date? { nonEmptyString.flatMap(AXJSON.parseDate) }
}

extension String {
    var trimmed: String { trimmingCharacters(in: .whitespacesAndNewlines) }
    var nonEmptyTrimmed: String? { let t = trimmed; return t.isEmpty ? nil : t }
}
