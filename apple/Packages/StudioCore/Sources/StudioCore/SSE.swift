import Foundation

public struct SSEMessage: Sendable, Equatable {
    public var event: String
    /// The stream's last event id (WHATWG): inherited by frames that carry no `id:` line. Use it to resume.
    public var id: String?
    public var data: String
    /// Optional server-suggested reconnect delay in milliseconds (`retry:` field).
    public var retry: Int?
    /// False when `id` was already delivered with an earlier frame and this one brought none of its own.
    var hasOwnId: Bool = true
    /// This frame's own position in the sequence. `nil` for frames sent outside it (`rate_limit`, `status_note`, `queue`, etc.).
    public var eventId: String? { hasOwnId ? id : nil }

    public init(event: String, id: String? = nil, data: String, retry: Int? = nil, hasOwnId: Bool = true) {
        self.event = event
        self.id = id
        self.data = data
        self.retry = retry
        self.hasOwnId = hasOwnId
    }
}

/// Incremental WHATWG Server-Sent Events parser operating on raw UTF-8 byte streams.
/// Handles `\n`, `\r\n`, and `\r` line endings, blank-line event dispatch, multi-line `data:` joined by `\n`,
/// `retry:` millisecond hints, leading UTF-8 BOM stripping, and an 8 MB single-event memory cap.
struct SSEParser: Sendable {
    static let defaultMaxEventBytes = 8 * 1024 * 1024

    let maxEventBytes: Int
    private var lineBuffer: [UInt8] = []
    private var sawCR = false
    private var checkedBOM = false
    private var bomProbe: [UInt8] = []

    private var eventName = ""
    private var eventId: String?
    private var deliveredId: String?
    private var frameHasId = false
    private var dataLines: [String] = []
    private var eventBytes = 0
    private var retryMs: Int?

    init(maxEventBytes: Int = defaultMaxEventBytes) {
        self.maxEventBytes = maxEventBytes
        self.lineBuffer.reserveCapacity(1024)
    }

    mutating func feed(_ byte: UInt8) throws -> SSEMessage? {
        if !checkedBOM {
            bomProbe.append(byte)
            let expected: [UInt8] = [0xEF, 0xBB, 0xBF]
            if bomProbe.count < 3 {
                if bomProbe[bomProbe.count - 1] == expected[bomProbe.count - 1] {
                    return nil
                }
                checkedBOM = true
                let replay = bomProbe
                bomProbe.removeAll(keepingCapacity: false)
                var yielded: SSEMessage?
                for b in replay {
                    if let m = try processByte(b) { yielded = m }
                }
                return yielded
            } else {
                checkedBOM = true
                let replay = bomProbe
                bomProbe.removeAll(keepingCapacity: false)
                if replay == expected {
                    return nil
                }
                var yielded: SSEMessage?
                for b in replay {
                    if let m = try processByte(b) { yielded = m }
                }
                return yielded
            }
        }
        return try processByte(byte)
    }

    mutating func feed<S: Sequence>(_ bytes: S) throws -> [SSEMessage] where S.Element == UInt8 {
        var out: [SSEMessage] = []
        for b in bytes {
            if let m = try feed(b) { out.append(m) }
        }
        return out
    }

    /// Flushes any buffered BOM probe bytes if the stream closed after 1–2 bytes.
    /// Per WHATWG SSE spec, an unterminated event without a trailing blank line is NOT dispatched on EOF.
    mutating func finish() {
        bomProbe.removeAll(keepingCapacity: false)
        lineBuffer.removeAll(keepingCapacity: false)
        dataLines.removeAll(keepingCapacity: false)
        eventName = ""
        eventBytes = 0
    }

    private mutating func processByte(_ byte: UInt8) throws -> SSEMessage? {
        if byte == 0x0A { // '\n'
            if sawCR {
                sawCR = false
                return nil
            }
            return try finishLine()
        }
        if byte == 0x0D { // '\r'
            sawCR = true
            return try finishLine()
        }
        sawCR = false
        if eventBytes + lineBuffer.count + 1 > maxEventBytes {
            throw APIError.server(
                status: 413,
                code: "sse_event_too_large",
                message: "실시간 이벤트 크기가 제한(8MB)을 넘었어요."
            )
        }
        lineBuffer.append(byte)
        return nil
    }

    private mutating func finishLine() throws -> SSEMessage? {
        if lineBuffer.isEmpty {
            return dispatch()
        }
        let line = String(decoding: lineBuffer, as: UTF8.self)
        let lineLen = lineBuffer.count
        lineBuffer.removeAll(keepingCapacity: true)

        if line.hasPrefix(":") {
            return nil
        }
        let (field, value) = SSE.split(line)
        switch field {
        case "event":
            eventName = value
        case "data":
            eventBytes += lineLen
            if eventBytes > maxEventBytes {
                throw APIError.server(
                    status: 413,
                    code: "sse_event_too_large",
                    message: "실시간 이벤트 크기가 제한(8MB)을 넘었어요."
                )
            }
            dataLines.append(value)
        case "id":
            if !value.contains("\0") {
                eventId = value.isEmpty ? nil : value
                frameHasId = true
            }
        case "retry":
            if !value.isEmpty, value.allSatisfy({ $0.isASCII && $0.isNumber }), let ms = Int(value) {
                retryMs = ms
            }
        default:
            break
        }
        return nil
    }

    private mutating func dispatch() -> SSEMessage? {
        defer {
            eventName = ""
            dataLines.removeAll(keepingCapacity: true)
            eventBytes = 0
            frameHasId = false
        }
        guard !dataLines.isEmpty else { return nil }
        // WHATWG: the last event ID persists across events and blocks without data (e.g. `id: 7\n\n`).
        // An id from such a block belongs to the next dispatched frame.
        let own = frameHasId || eventId != deliveredId
        deliveredId = eventId
        let msg = SSEMessage(
            event: eventName.isEmpty ? "message" : eventName,
            id: eventId,
            data: dataLines.joined(separator: "\n"),
            retry: retryMs,
            hasOwnId: own
        )
        return msg
    }
}

/// A standard WHATWG Server-Sent Events reader over URLSession bytes. The caller owns reconnection.
public enum SSE {
    /// With `announceOpen`, the first message is this event as soon as the server accepted the stream.
    public static let openEvent = "ax-open"

    /// Default client-side keepalive watchdog timeout (daemon sends `: keepalive` every 20-25s).
    public static let defaultKeepaliveTimeout: Duration = .seconds(60)

    /// Single-event payload size cap (8 MB).
    public static let maxEventBytes = SSEParser.defaultMaxEventBytes

    /// Dedicated URLSession tuned for long-lived SSE streams.
    public static let defaultSession: URLSession = {
        let cfg = URLSessionConfiguration.default
        cfg.waitsForConnectivity = true
        cfg.timeoutIntervalForRequest = 60
        cfg.timeoutIntervalForResource = .greatestFiniteMagnitude
        cfg.requestCachePolicy = .reloadIgnoringLocalCacheData
        cfg.urlCache = nil
        return URLSession(configuration: cfg)
    }()

    /// Test hook allowing global `URLProtocol.registerClass` tests (`URLSession.shared`) to intercept default SSE streams.
    nonisolated(unsafe) internal static var defaultSessionOverride: URLSession? = nil

    private final class WatchdogState: @unchecked Sendable {
        private let lock = NSLock()
        private var lastActivity = ContinuousClock.now
        private var _timedOut = false
        private var cancelHandler: (() -> Void)?

        func setCancelHandler(_ handler: @escaping () -> Void) {
            lock.withLock { cancelHandler = handler }
        }

        func touch() {
            lock.withLock { lastActivity = ContinuousClock.now }
        }

        func remaining(timeout: Duration) -> Duration {
            lock.withLock { timeout - (ContinuousClock.now - lastActivity) }
        }

        func triggerTimeout() {
            let cancel: (() -> Void)? = lock.withLock {
                _timedOut = true
                return cancelHandler
            }
            cancel?()
        }

        var isTimedOut: Bool {
            lock.withLock { _timedOut }
        }
    }

    private static func inferredBaseURL(for requestURL: URL) -> URL {
        guard var comps = URLComponents(url: requestURL, resolvingAgainstBaseURL: false) else {
            return requestURL
        }
        if let range = comps.path.range(of: "/m/v1/app/") {
            comps.path = String(comps.path[..<range.lowerBound])
        } else {
            comps.path = ""
        }
        comps.query = nil
        comps.fragment = nil
        return comps.url ?? requestURL
    }

    public static func stream(
        _ request: URLRequest,
        session: URLSession? = nil,
        baseURL: URL? = nil,
        announceOpen: Bool = false,
        keepaliveTimeout: Duration = SSE.defaultKeepaliveTimeout,
        maxEventBytes: Int = SSE.maxEventBytes
    ) -> AsyncThrowingStream<SSEMessage, Error> {
        let effectiveSession: URLSession = {
            if let session, session !== URLSession.shared { return session }
            return defaultSessionOverride ?? defaultSession
        }()
        let redirectDelegate: APIRedirectDelegate? = (baseURL ?? request.url.map(inferredBaseURL)).map {
            APIRedirectDelegate(baseURL: $0, blockExternal: true)
        }
        return AsyncThrowingStream { continuation in
            let state = WatchdogState()
            let task = Task {
                var watchdog: Task<Void, Never>?
                defer { watchdog?.cancel() }
                do {
                    var r = request
                    r.setValue("text/event-stream", forHTTPHeaderField: "Accept")
                    r.setValue("no-cache", forHTTPHeaderField: "Cache-Control")
                    r.timeoutInterval = 60
                    let (bytes, response) = try await effectiveSession.bytes(for: r, delegate: redirectDelegate)
                    if let http = response as? HTTPURLResponse {
                        if !(200..<300).contains(http.statusCode) {
                            var errData = Data()
                            errData.reserveCapacity(1024)
                            for try await byte in bytes {
                                errData.append(byte)
                                if errData.count >= 16_384 { break }
                            }
                            try APIClient.mapHTTPResponse(http, data: errData)
                        }
                        let contentType = (http.value(forHTTPHeaderField: "Content-Type") ?? "").lowercased()
                        if !contentType.contains("text/event-stream") {
                            throw APIError.server(
                                status: http.statusCode,
                                code: "invalid_content_type",
                                message: "실시간 스트림 응답 형식이 올바르지 않아요."
                            )
                        }
                    }
                    if announceOpen { continuation.yield(SSEMessage(event: openEvent, id: nil, data: "")) }
                    state.touch()
                    if keepaliveTimeout > .zero {
                        watchdog = Task {
                            while !Task.isCancelled {
                                let rem = state.remaining(timeout: keepaliveTimeout)
                                if rem <= .zero {
                                    state.triggerTimeout()
                                    return
                                }
                                try? await Task.sleep(for: rem)
                            }
                        }
                    }
                    var parser = SSEParser(maxEventBytes: maxEventBytes)
                    var bytesSinceTouch = 0
                    for try await byte in bytes {
                        bytesSinceTouch += 1
                        if byte == 0x0A || byte == 0x0D || bytesSinceTouch >= 4096 {
                            // Reset keepalive watchdog on line boundaries (including `: keepalive`) and large chunks.
                            state.touch()
                            bytesSinceTouch = 0
                        }
                        if let msg = try parser.feed(byte) {
                            continuation.yield(msg)
                        }
                    }
                    parser.finish()
                    if state.isTimedOut {
                        continuation.finish(throwing: APIError.offline)
                    } else {
                        continuation.finish()
                    }
                } catch is CancellationError {
                    continuation.finish(throwing: state.isTimedOut ? APIError.offline : CancellationError())
                } catch let e as URLError {
                    if state.isTimedOut {
                        continuation.finish(throwing: APIError.offline)
                    } else {
                        continuation.finish(throwing: APIClient.mapURLError(e))
                    }
                } catch {
                    continuation.finish(throwing: state.isTimedOut ? APIError.offline : error)
                }
            }
            state.setCancelHandler { task.cancel() }
            continuation.onTermination = { _ in task.cancel() }
        }
    }

    static func split(_ line: String) -> (String, String) {
        guard let i = line.firstIndex(of: ":") else { return (line, "") }
        var v = line[line.index(after: i)...]
        if v.hasPrefix(" ") { v = v.dropFirst() }
        return (String(line[..<i]), String(v))
    }
}
