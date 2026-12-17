import Foundation

/// 라떼 inline ask (server feature `latte-ask`, ax-devstudio `POST latte/ask` · `GET latte/ask/<id>`):
/// a screen asks 라떼 and shows the answer right there, instead of writing in the 라떼 room and switching tabs.
public struct LatteAnswer: Decodable, Sendable, Equatable {
    public var id: String
    /// "working" while 라떼 is still on it, "done" when `text` is the answer.
    public var state: String
    public var text: String?
    public var more: [String]?
    /// A confirm card / choice question went to the 라떼 room (it needs a tap there).
    public var card: Bool?
    /// Something (a card or an image) went to the 라떼 room.
    public var room: Bool?
    /// No real answer: `text` is a plain line saying so.
    public var failed: Bool?

    public var done: Bool { state == "done" }
    /// The whole answer as one markdown text.
    public var fullText: String { ([text ?? ""] + (more ?? [])).filter { !$0.isEmpty }.joined(separator: "\n\n") }
}

extension APIClient {
    /// Starts the ask; the server waits up to ~25 s, so a quick answer comes back already `done`.
    public func latteAsk(_ text: String, context: String? = nil) async throws -> LatteAnswer {
        // the server takes up to 4000 / 6000 UTF-16 units (JS string length) and refuses longer ones.
        // The question is never cut (an instruction at its end must not be dropped); the screen's context may be.
        let question = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if question.utf16.count > Self.latteAskTextLimit {
            throw APIError.server(status: 413, code: "too_long", message: "질문이 너무 길어요. \(Self.latteAskTextLimit)자 안으로 줄여 주세요.")
        }
        var body: [String: JSONValue] = ["text": .string(question)]
        if let context, !context.isEmpty { body["context"] = .string(Self.clipUTF16(context, 6000)) }
        var r = request(url("latte/ask"), method: "POST")
        r.setValue("application/json", forHTTPHeaderField: "Content-Type")
        r.httpBody = try JSONEncoder().encode(body)
        r.timeoutInterval = 75
        return try await send(r)
    }

    /// The longest question the server takes, in UTF-16 units.
    public static let latteAskTextLimit = 4000
    /// Whether `text` fits as a 라떼 question.
    public static func fitsLatteAsk(_ text: String) -> Bool { text.trimmingCharacters(in: .whitespacesAndNewlines).utf16.count <= latteAskTextLimit }

    /// `s` cut on a character boundary so its UTF-16 length is at most `max` (the server counts UTF-16 units, after trimming).
    public static func clipUTF16(_ s: String, _ max: Int) -> String {
        let t = s.trimmingCharacters(in: .whitespacesAndNewlines)
        if t.utf16.count <= max { return t }
        var n = 0
        var end = t.startIndex
        for i in t.indices {
            let w = t[i].utf16.count
            if n + w > max { break }
            n += w
            end = t.index(after: i)
        }
        return String(t[..<end])
    }

    /// Long poll: waits up to ~25 s on the server for the answer.
    public func latteAskStatus(_ id: String) async throws -> LatteAnswer {
        var r = request(url("latte/ask/\(id)", query: ["wait": "25"]))
        r.timeoutInterval = 75
        return try await send(r)
    }

    /// Asks and waits for the answer (up to `limit`, polling while 라떼 works).
    public func latteAskAndWait(_ text: String, context: String? = nil, limit: Duration = .seconds(16 * 60)) async throws -> LatteAnswer {
        let start = ContinuousClock.now
        var a = try await latteAsk(text, context: context)
        var misses = 0
        while !a.done {
            try Task.checkCancellation()
            if ContinuousClock.now - start > limit { throw APIError.server(status: 504, code: "slow", message: "답이 너무 오래 걸려요. 다시 물어봐 주세요.") }
            do {
                a = try await latteAskStatus(a.id)
                misses = 0
            } catch APIError.offline where misses < 5 {
                // a phone that dropped off the network for a moment: the ask keeps running on the Mac
                misses += 1
                try await Task.sleep(for: .seconds(3))
            }
        }
        return a
    }
}
