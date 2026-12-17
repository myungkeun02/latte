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

    public static func stream(_ request: URLRequest, session: URLSession = .shared, announceOpen: Bool = false) -> AsyncThrowingStream<SSEMessage, Error> {
        AsyncThrowingStream { continuation in
            let task = Task {
                do {
                    var r = request
                    r.setValue("text/event-stream", forHTTPHeaderField: "Accept")
                    r.timeoutInterval = 3600
                    let (bytes, response) = try await session.bytes(for: r)
                    if let http = response as? HTTPURLResponse, !(200..<300).contains(http.statusCode) {
                        var errData = Data()
                        errData.reserveCapacity(1024)
                        for try await byte in bytes {
                            errData.append(byte)
                            if errData.count >= 16_384 { break }
                        }
                        try APIClient.mapHTTPResponse(http, data: errData)
                    }
                    if announceOpen { continuation.yield(SSEMessage(event: openEvent, id: nil, data: "")) }
                    var event = "message", id: String?, data: [String] = []
                    for try await line in bytes.lines {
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
                    continuation.finish()
                } catch let e as URLError {
                    continuation.finish(throwing: APIClient.mapURLError(e))
                } catch {
                    continuation.finish(throwing: error)
                }
            }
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
