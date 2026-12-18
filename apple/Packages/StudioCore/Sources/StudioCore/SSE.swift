import Foundation

public struct SSEMessage: Sendable {
    public var event: String
    public var id: String?
    public var data: String
}

/// A minimal Server-Sent Events reader over URLSession bytes. The caller owns reconnection.
public enum SSE {
    /// With `announceOpen`, the first message is this event as soon as the server accepted the stream.
    public static let openEvent = "ax-open"

    /// Default client-side keepalive watchdog timeout (daemon sends `: keepalive` every 20-25s).
    public static let defaultKeepaliveTimeout: Duration = .seconds(60)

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

    public static func stream(
        _ request: URLRequest,
        session: URLSession? = nil,
        announceOpen: Bool = false,
        keepaliveTimeout: Duration = SSE.defaultKeepaliveTimeout
    ) -> AsyncThrowingStream<SSEMessage, Error> {
        let effectiveSession: URLSession = {
            if let session, session !== URLSession.shared { return session }
            return defaultSessionOverride ?? defaultSession
        }()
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
                    let (bytes, response) = try await effectiveSession.bytes(for: r)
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
                    var event = "message", id: String?, data: [String] = []
                    for try await line in bytes.lines {
                        // Reset keepalive watchdog on EVERY line, including `: keepalive` comments.
                        state.touch()
                        // `lines` drops empty lines, so a new `event:`/`id:` after data marks the boundary too.
                        if line.hasPrefix(":") { continue }
                        let (field, value) = split(line)
                        if (field == "event" || field == "id") && !data.isEmpty {
                            continuation.yield(SSEMessage(event: event, id: id, data: data.joined(separator: "\n")))
                            event = "message"; id = nil; data = []
                        }
                        switch field {
                        case "event": event = value
                        case "id": id = value
                        case "data":
                            data.append(value)
                            // Every server here sends one data line per event: flush right away so nothing waits for the next one.
                            continuation.yield(SSEMessage(event: event, id: id, data: data.joined(separator: "\n")))
                            event = "message"; id = nil; data = []
                        default: break
                        }
                    }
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
