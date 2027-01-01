import Foundation
import Synchronization
import XCTest
@testable import StudioCore

private struct WeakStubRef: @unchecked Sendable {
    weak var value: IntegrityStubProtocol?
}

private final class IntegrityStubProtocol: URLProtocol {
    struct Reply: Sendable {
        var status: Int = 200
        var headers: [String: String] = ["Content-Type": "application/json"]
        var body: Data = Data()
        var delay: Double = 0
        var keepOpen: Bool = false
    }

    private static let handlerLock = Mutex<(@Sendable (URLRequest) -> Reply)?>(nil)
    private let cancelled = Mutex(false)

    static func setHandler(_ handler: (@Sendable (URLRequest) -> Reply)?) {
        handlerLock.withLock { $0 = handler }
    }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        guard let handler = Self.handlerLock.withLock({ $0 }), let url = request.url else {
            client?.urlProtocol(self, didFailWithError: URLError(.badURL))
            return
        }
        let reply = handler(request)
        let ref = WeakStubRef(value: self)
        let deliver: @Sendable () -> Void = {
            guard let proto = ref.value, !proto.cancelled.withLock({ $0 }) else { return }
            let resp = HTTPURLResponse(url: url, statusCode: reply.status, httpVersion: nil, headerFields: reply.headers)!
            proto.client?.urlProtocol(proto, didReceive: resp, cacheStoragePolicy: .notAllowed)
            if !reply.body.isEmpty {
                proto.client?.urlProtocol(proto, didLoad: reply.body)
            }
            if !reply.keepOpen {
                proto.client?.urlProtocolDidFinishLoading(proto)
            }
        }
        if reply.delay > 0 {
            DispatchQueue.global().asyncAfter(deadline: .now() + reply.delay, execute: deliver)
        } else {
            DispatchQueue.global().async(execute: deliver)
        }
    }

    override func stopLoading() {
        cancelled.withLock { $0 = true }
    }
}

private func jsonReply(_ string: String, status: Int = 200, delay: Double = 0) -> IntegrityStubProtocol.Reply {
    .init(status: status, body: Data(string.utf8), delay: delay)
}

private func sseReply(_ string: String = "") -> IntegrityStubProtocol.Reply {
    .init(headers: ["Content-Type": "text/event-stream"], body: Data(string.utf8), keepOpen: true)
}

private final class AtomicCounter: Sendable {
    private let value = Mutex(0)
    @discardableResult func bump() -> Int { value.withLock { $0 += 1; return $0 } }
    var count: Int { value.withLock { $0 } }
}

/// P0 SSE & DevStore integrity tests: un-ID'd frames, unknown cursor handling, REST/SSE races,
/// sequence reset detection, same-server token rotation, locked backoff floor, and cross-server guards.
@MainActor
final class LatteSSEIntegrityTests: XCTestCase {
    private func makeClient(_ tenant: String = "a", token: String = "token", deviceId: String = "dev-1") -> APIClient {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [IntegrityStubProtocol.self]
        return APIClient(
            config: ServerConfig(
                baseURL: URL(string: "https://integrity.example.test/\(tenant)")!,
                token: token,
                deviceId: deviceId,
                deviceName: "test"
            ),
            session: URLSession(configuration: config)
        )
    }

    private func decode<T: Decodable>(_ type: T.Type, _ raw: String) throws -> T {
        try AXJSON.decoder.decode(type, from: Data(raw.utf8))
    }

    private func eventually(_ what: String = "condition", line: UInt = #line, _ condition: () -> Bool) async {
        for _ in 0..<300 {
            if condition() { return }
            try? await Task.sleep(for: .milliseconds(10))
        }
        XCTFail("Timed out waiting for: \(what)", line: line)
    }

    private func applyMessages(_ messages: [SSEMessage], into dev: DevStore, _ id: String) {
        var cursor = dev.resolvedLastEventId(for: id)
        for msg in messages {
            XCTAssertEqual(dev.applySessionMessage(msg, to: id, lastId: &cursor), .continued)
        }
    }

    override func tearDown() {
        IntegrityStubProtocol.setHandler(nil)
        super.tearDown()
    }

    // MARK: 1. Un-ID'd frames and unknown events

    func testParserSeparatesInheritedIdFromFramesOwnId() throws {
        var parser = SSEParser()
        var ids: [String?] = []
        var ownIds: [String?] = []
        // 7: own. Then inherited. Then a data-less `id: 8` block delivered with the next frame.
        let raw = "id: 7\ndata: a\n\ndata: b\n\nid: 8\n\ndata: c\n\ndata: d\n\nid: 8\ndata: e\n\n"
        for message in try parser.feed(raw.utf8) {
            ids.append(message.id)
            ownIds.append(message.eventId)
        }
        XCTAssertEqual(ids, ["7", "7", "8", "8", "8"], "WHATWG stream-level resume id stays sticky")
        XCTAssertEqual(ownIds, ["7", nil, "8", nil, "8"], "Only frames with their own id report eventId")
    }

    func testFramesWithoutOwnIdAreAppliedAfterSequencedFrame() async throws {
        let api = makeClient()
        let dev = DevStore(client: { api }, cacheURL: nil)
        defer { dev.disconnect() }
        dev.details["s"] = try decode(DevSession.self, #"{"id":"s","status":"running","streamSeq":49,"turns":[]}"#)
        IntegrityStubProtocol.setHandler { req in
            guard req.url?.lastPathComponent == "stream" else { return .init(status: 404) }
            return sseReply("""
            id: 50
            event: turn
            data: {"turn":{"id":"t","role":"assistant","text":"hi","status":"running"}}

            event: rate_limit
            data: {"reading":{"vendor":"claude","account":"a","fiveHour":{"utilization":0.4}}}

            event: status_note
            data: {"sessionId":"s","message":"Running tests"}

            event: queue
            data: {"sessionId":"s","queue":[{"id":"q","text":"next","at":"2026-12-31T00:00:00Z"}]}


            """)
        }
        dev.follow("s")
        await eventually("sequenced turn") { dev.details["s"]?.turns?.first?.text == "hi" }
        await eventually("un-ID'd queue frame") { dev.details["s"]?.queue?.first?.id == "q" }
        XCTAssertEqual(dev.liveRateLimits.count, 1)
        XCTAssertEqual(dev.details["s"]?.statusNote, "Running tests")
        XCTAssertEqual(dev.lastEventIds["s"], "50", "Un-ID'd frames must not move the cursor")
    }

    func testSequentialUnknownEventAdvancesCursorWithoutResync() async throws {
        let api = makeClient()
        let dev = DevStore(client: { api }, cacheURL: nil)
        defer { dev.disconnect() }
        dev.details["s"] = try decode(DevSession.self, #"{"id":"s","status":"running","streamSeq":50,"turns":[]}"#)
        let snapshots = AtomicCounter()
        IntegrityStubProtocol.setHandler { req in
            guard req.url?.lastPathComponent == "stream" else {
                snapshots.bump()
                return jsonReply(#"{"data":{"session":{"id":"s","status":"running","streamSeq":52,"turns":[{"id":"t","role":"assistant","text":"snapshot"}]}}}"#)
            }
            return sseReply("""
            id: 51
            event: future_event_from_newer_server
            data: {}

            id: 52
            event: turn
            data: {"turn":{"id":"t","role":"assistant","text":"streamed","status":"running"}}


            """)
        }
        dev.follow("s")
        await eventually("turn after unknown event") { dev.details["s"]?.turns?.isEmpty == false }
        XCTAssertEqual(dev.details["s"]?.turns?.first?.text, "streamed")
        XCTAssertEqual(dev.lastEventIds["s"], "52")
        XCTAssertEqual(snapshots.count, 0, "Sequential unknown event must not trigger resync")
    }

    func testUnknownEventNeverHidesRealGap() throws {
        let dev = DevStore(client: { nil }, cacheURL: nil)
        defer { dev.disconnect() }
        dev.details["s"] = try decode(DevSession.self, #"{"id":"s","status":"running","streamSeq":50,"turns":[]}"#)
        var cursor: String? = "50"
        XCTAssertEqual(
            dev.applySessionMessage(SSEMessage(event: "unknown_future", id: "52", data: "{}"), to: "s", lastId: &cursor),
            .continued
        )
        XCTAssertEqual(cursor, "50", "Gapped unknown event must not advance cursor")
        let outcome = dev.applySessionMessage(
            SSEMessage(event: "status", id: "53", data: #"{"sessionId":"s","status":"running"}"#),
            to: "s",
            lastId: &cursor
        )
        XCTAssertEqual(outcome, .needsResync(fallbackEventID: "53"))
        XCTAssertEqual(cursor, "50")
    }

    func testMalformedFrameFollowedByDeltaTriggersResyncWhileCleanCoalescedDeltaContinues() throws {
        let dev = DevStore(client: { nil }, cacheURL: nil)
        defer { dev.disconnect() }
        dev.details["s"] = try decode(
            DevSession.self,
            #"{"id":"s","status":"running","streamSeq":50,"turns":[{"id":"t1","role":"assistant","text":"Hi","status":"running"}]}"#
        )

        // 1) Normal coalesced delta replay (sawMalformed == false): prev=50 -> seq=53 delta continues with 0 resyncs.
        var cleanCursor: String? = "50"
        var cleanMalformed = false
        let cleanOutcome = dev.applySessionMessage(
            SSEMessage(event: "delta", id: "53", data: #"{"turnId":"t1","text":"!"}"#),
            to: "s",
            lastId: &cleanCursor,
            sawMalformed: &cleanMalformed
        )
        XCTAssertEqual(cleanOutcome, .continued)
        XCTAssertEqual(cleanCursor, "53")
        XCTAssertFalse(cleanMalformed)
        XCTAssertEqual(dev.details["s"]?.turns?.first?.text, "Hi!")

        // 2) Cursor=50 -> seq=51 malformed -> seq=52 delta for known turn MUST trigger resync (never silently skip 51).
        var cursor: String? = "50"
        var sawMalformed = false
        let malformedOutcome = dev.applySessionMessage(
            SSEMessage(event: "turn", id: "51", data: "{not valid json"),
            to: "s",
            lastId: &cursor,
            sawMalformed: &sawMalformed
        )
        XCTAssertEqual(malformedOutcome, .continued)
        XCTAssertEqual(cursor, "50", "Malformed frame must not advance cursor")
        XCTAssertTrue(sawMalformed, "Malformed frame must mark stream as having lost a frame")

        let deltaAfterMalformed = dev.applySessionMessage(
            SSEMessage(event: "delta", id: "52", data: #"{"turnId":"t1","text":"?"}"#),
            to: "s",
            lastId: &cursor,
            sawMalformed: &sawMalformed
        )
        XCTAssertEqual(deltaAfterMalformed, .needsResync(fallbackEventID: "52"))
        XCTAssertEqual(cursor, "50", "Cursor must not skip past malformed seq 51")
        XCTAssertEqual(dev.details["s"]?.turns?.first?.text, "Hi!", "Delta after malformed frame must wait for resync")
    }

    func testLiveStreamMalformedFollowedByDeltaResyncsThenResetsFlag() async throws {
        let api = makeClient()
        let dev = DevStore(client: { api }, cacheURL: nil)
        defer { dev.disconnect() }
        dev.details["s"] = try decode(
            DevSession.self,
            #"{"id":"s","status":"running","streamSeq":50,"turns":[{"id":"t1","role":"assistant","text":"Hi","status":"running"}]}"#
        )
        let snapshots = AtomicCounter(), streamOpens = AtomicCounter()
        IntegrityStubProtocol.setHandler { req in
            if req.url?.lastPathComponent == "stream" {
                let open = streamOpens.bump()
                if open == 1 {
                    return sseReply("""
                    id: 51
                    event: turn
                    data: {broken

                    id: 52
                    event: delta
                    data: {"turnId":"t1","text":" skipped"}


                    """)
                }
                // After resync to seq 52, a normal coalesced delta jump (52 -> 55) must continue with 0 extra resyncs.
                return sseReply("""
                id: 55
                event: delta
                data: {"turnId":"t1","text":" done"}

                id: 56
                event: status
                data: {"sessionId":"s","status":"idle"}


                """)
            }
            snapshots.bump()
            return jsonReply(#"{"data":{"session":{"id":"s","status":"running","streamSeq":52,"turns":[{"id":"t1","role":"assistant","text":"Hi recovered","status":"running"}]}}}"#)
        }
        dev.follow("s")
        await eventually("recovered after malformed resync and subsequent coalesced delta") {
            dev.details["s"]?.status == "idle"
        }
        XCTAssertEqual(snapshots.count, 1, "Exactly one resync must recover malformed seq 51")
        XCTAssertEqual(dev.details["s"]?.turns?.first?.text, "Hi recovered done")
        XCTAssertEqual(dev.lastEventIds["s"], "56")
    }

    func testCoalescedDeltaReplayDoesNotTriggerResyncStorm() async throws {
        let api = makeClient()
        let dev = DevStore(client: { api }, cacheURL: nil)
        defer { dev.disconnect() }
        dev.details["s"] = try decode(
            DevSession.self,
            #"{"id":"s","status":"running","streamSeq":1,"turns":[{"id":"t1","role":"assistant","text":"Hi","status":"running"}]}"#
        )
        let snapshots = AtomicCounter(), streamOpens = AtomicCounter()
        IntegrityStubProtocol.setHandler { req in
            guard req.url?.lastPathComponent == "stream" else {
                snapshots.bump()
                return jsonReply(#"{"data":{"session":{"id":"s","status":"running","streamSeq":6,"turns":[{"id":"t1","role":"assistant","text":"snapshot","status":"running"}]}}}"#)
            }
            streamOpens.bump()
            // DevBus.replay() folds consecutive deltas (seq 2..5) under the last seq (5), followed by status at seq 6.
            return sseReply("""
            id: 5
            event: delta
            data: {"turnId":"t1","text":", world!"}

            id: 6
            event: status
            data: {"sessionId":"s","status":"idle"}


            """)
        }
        dev.follow("s")
        await eventually("coalesced delta and status applied") { dev.details["s"]?.status == "idle" }
        XCTAssertEqual(dev.details["s"]?.turns?.first?.text, "Hi, world!")
        XCTAssertEqual(dev.lastEventIds["s"], "6")
        XCTAssertEqual(snapshots.count, 0, "Coalesced delta replay must not trigger any snapshot resync")
        XCTAssertEqual(streamOpens.count, 1, "Stream must stay open without reconnecting")
    }

    func testPersistentGapResyncRespectsBoundedBackoff() async throws {
        let api = makeClient()
        let dev = DevStore(client: { api }, cacheURL: nil)
        defer { dev.disconnect() }
        dev.sessionRetryDelay = .milliseconds(200)
        dev.details["s"] = try decode(DevSession.self, #"{"id":"s","status":"running","streamSeq":1,"turns":[]}"#)
        let snapshots = AtomicCounter(), streamOpens = AtomicCounter()
        IntegrityStubProtocol.setHandler { req in
            if req.url?.lastPathComponent == "stream" {
                streamOpens.bump()
                return sseReply("id: 10\nevent: status\ndata: {\"sessionId\":\"s\",\"status\":\"running\"}\n\n")
            }
            snapshots.bump()
            // Server keeps returning stale streamSeq=1 to simulate a persistent resync loop condition.
            return jsonReply(#"{"data":{"session":{"id":"s","status":"running","streamSeq":1,"turns":[]}}}"#)
        }
        dev.follow("s")
        try await Task.sleep(for: .milliseconds(800))
        // Bounded backoff (~200ms, ~250ms, ~500ms) prevents a zero-delay storm (would be dozens without backoff).
        XCTAssertLessThanOrEqual(snapshots.count, 4, "Persistent gap resync must back off (got \(snapshots.count))")
        XCTAssertLessThanOrEqual(streamOpens.count, 5, "Stream reconnects must back off (got \(streamOpens.count))")
    }

    // MARK: 2. REST vs live SSE overwrite races

    func testStaleSendResponseKeepsNewerStreamedReply() async throws {
        let api = makeClient()
        let dev = DevStore(client: { api }, cacheURL: nil)
        defer { dev.disconnect() }
        dev.details["s"] = try decode(DevSession.self, #"{"id":"s","status":"idle","streamSeq":41,"turns":[{"id":"h","role":"assistant","text":"history","at":1}]}"#)
        let sent = AtomicCounter(), resumedAt = Mutex<String?>(nil)
        IntegrityStubProtocol.setHandler { req in
            if req.url?.lastPathComponent == "stream" {
                resumedAt.withLock { $0 = req.value(forHTTPHeaderField: "Last-Event-ID") }
                return sseReply()
            }
            guard req.url?.lastPathComponent == "send" else { return .init(status: 404) }
            sent.bump()
            return jsonReply(#"{"data":{"session":{"id":"s","status":"running","streamSeq":43,"title":"Updated Title","turns":[{"id":"h","role":"assistant","text":"history","at":1},{"id":"u","role":"user","text":"go","at":2},{"id":"a","role":"assistant","text":"","status":"running","at":3}]}}}"#, delay: 0.25)
        }
        let task = Task { await dev.send("s", prompt: "go", targets: [], mode: "each", images: []) }
        await eventually("send started") { sent.count == 1 }
        applyMessages([
            SSEMessage(event: "turn", id: "42", data: #"{"turn":{"id":"u","role":"user","text":"go","at":2}}"#),
            SSEMessage(event: "turn", id: "43", data: #"{"turn":{"id":"a","role":"assistant","text":"","status":"running","at":3}}"#),
            SSEMessage(event: "delta", id: "44", data: #"{"turnId":"a","text":"Hello "}"#),
            SSEMessage(event: "tool", id: "45", data: #"{"turnId":"a","tool":{"id":"x","name":"Bash","summary":"ls","status":"running"}}"#),
            SSEMessage(event: "delta", id: "46", data: #"{"turnId":"a","text":"world"}"#),
        ], into: dev, "s")
        let accepted = await task.value
        XCTAssertTrue(accepted)
        XCTAssertEqual(dev.details["s"]?.turns?.map(\.id), ["h", "u", "a"])
        XCTAssertEqual(dev.details["s"]?.turns?.last?.text, "Hello world")
        XCTAssertEqual(dev.details["s"]?.turns?.last?.tools?.map(\.id), ["x"])
        XCTAssertEqual(dev.details["s"]?.title, "Updated Title")
        XCTAssertEqual(dev.resolvedLastEventId(for: "s"), "46")
        await eventually("stream resumes") { resumedAt.withLock { $0 } != nil }
        XCTAssertEqual(resumedAt.withLock { $0 }, "46")
    }

    func testStaleSendResponseDoesNotRollBackStreamedCompletionOrQueue() async throws {
        let api = makeClient()
        let dev = DevStore(client: { api }, cacheURL: nil)
        defer { dev.disconnect() }
        dev.details["s"] = try decode(DevSession.self, #"{"id":"s","status":"running","streamSeq":41,"turns":[{"id":"a","role":"assistant","text":"par","status":"running","at":1}]}"#)
        let sent = AtomicCounter()
        IntegrityStubProtocol.setHandler { req in
            if req.url?.lastPathComponent == "stream" { return sseReply() }
            guard req.url?.lastPathComponent == "send" else { return .init(status: 404) }
            sent.bump()
            return jsonReply(#"{"data":{"queued":true,"queue":[{"id":"q","text":"next"}],"session":{"id":"s","status":"running","streamSeq":41,"queue":[{"id":"q","text":"next"}],"turns":[{"id":"a","role":"assistant","text":"par","status":"running","at":1}]}}}"#, delay: 0.25)
        }
        let task = Task { await dev.send("s", prompt: "next", targets: [], mode: "each", images: []) }
        await eventually("send started") { sent.count == 1 }
        applyMessages([
            SSEMessage(event: "turn", id: "42", data: #"{"turn":{"id":"a","role":"assistant","text":"partial done","status":"done","at":1}}"#),
            SSEMessage(event: "queue", id: "43", data: #"{"sessionId":"s","queue":[]}"#),
            SSEMessage(event: "status", id: "44", data: #"{"sessionId":"s","status":"idle"}"#),
        ], into: dev, "s")
        _ = await task.value
        XCTAssertEqual(dev.details["s"]?.turns?.map(\.text), ["partial done"])
        XCTAssertEqual(dev.details["s"]?.turns?.first?.status, "done")
        XCTAssertEqual(dev.details["s"]?.status, "idle")
        XCTAssertNil(dev.details["s"]?.queue, "A queue already drained by the stream must not come back")
    }

    func testStaleOpenResponseKeepsStreamedTextAndAddsHistory() async throws {
        let api = makeClient()
        let dev = DevStore(client: { api }, cacheURL: nil)
        defer { dev.disconnect() }
        dev.details["s"] = try decode(DevSession.self, #"{"id":"s","status":"running"}"#)
        let requested = AtomicCounter()
        IntegrityStubProtocol.setHandler { req in
            if req.url?.lastPathComponent == "stream" { return sseReply() }
            guard req.url?.query?.contains("limit=30") == true else { return .init(status: 404) }
            requested.bump()
            return jsonReply(#"{"data":{"session":{"id":"s","status":"running","streamSeq":42,"firstIndex":5,"hasMore":true,"turns":[{"id":"h","role":"assistant","text":"history","at":1},{"id":"a","role":"assistant","text":"","status":"running","at":3}]}}}"#, delay: 0.25)
        }
        let task = Task { await dev.open("s") }
        await eventually("open started") { requested.count == 1 }
        dev.follow("s")
        applyMessages([
            SSEMessage(event: "turn", id: "42", data: #"{"turn":{"id":"a","role":"assistant","text":"","status":"running","at":3}}"#),
            SSEMessage(event: "delta", id: "43", data: #"{"turnId":"a","text":"Hello "}"#),
            SSEMessage(event: "delta", id: "44", data: #"{"turnId":"a","text":"world"}"#),
        ], into: dev, "s")
        await task.value
        XCTAssertEqual(dev.details["s"]?.turns?.map(\.id), ["h", "a"])
        XCTAssertEqual(dev.details["s"]?.turns?.last?.text, "Hello world")
        XCTAssertEqual(dev.details["s"]?.hasMore, true)
        XCTAssertEqual(dev.details["s"]?.firstIndex, 5)
        XCTAssertEqual(dev.resolvedLastEventId(for: "s"), "44")
    }

    func testResumeKeepsLoadedTurnsAndStaleResumeKeepsStreamedState() async throws {
        let api = makeClient()
        for (label, turns, expected) in [
            ("summary", "", ["1", "2", "3"]),
            ("empty page", #","turns":[]"#, ["1", "2", "3"]),
            ("last page", #","firstIndex":2,"hasMore":true,"turns":[{"id":"3","role":"assistant","text":"c!","at":3},{"id":"4","role":"assistant","text":"d","at":4}]"#, ["1", "2", "3", "4"]),
        ] {
            let dev = DevStore(client: { api }, cacheURL: nil)
            defer { dev.disconnect() }
            dev.details["s"] = try decode(DevSession.self, #"{"id":"s","status":"idle","resumable":true,"streamSeq":9,"firstIndex":0,"hasMore":false,"turns":[{"id":"1","text":"a","at":1},{"id":"2","text":"b","at":2},{"id":"3","text":"c","at":3}]}"#)
            let body = #"{"data":{"session":{"id":"s","status":"running"\#(turns)}}}"#
            IntegrityStubProtocol.setHandler { req in
                switch req.url?.lastPathComponent {
                case "stream": sseReply()
                case "resume": jsonReply(body)
                default: .init(status: 404)
                }
            }
            let ok = await dev.resume("s")
            XCTAssertTrue(ok, label)
            XCTAssertEqual(dev.details["s"]?.turns?.map(\.id), expected, label)
            XCTAssertEqual(dev.details["s"]?.status, "running", label)
            XCTAssertEqual(dev.details["s"]?.firstIndex, 0, label)
        }

        let dev = DevStore(client: { api }, cacheURL: nil)
        defer { dev.disconnect() }
        let raw = #"{"id":"s","status":"idle","resumable":true,"streamSeq":9,"turns":[{"id":"a","role":"assistant","text":"one","at":1}]}"#
        dev.details["s"] = try decode(DevSession.self, raw)
        dev.upsert(try decode(DevSession.self, raw))
        let requested = AtomicCounter()
        IntegrityStubProtocol.setHandler { req in
            if req.url?.lastPathComponent == "stream" { return sseReply() }
            guard req.url?.lastPathComponent == "resume" else { return .init(status: 404) }
            requested.bump()
            return jsonReply(#"{"data":{"session":{"id":"s","status":"running","streamSeq":9,"turns":[{"id":"a","role":"assistant","text":"one","at":1}]}}}"#, delay: 0.25)
        }
        let task = Task { await dev.resume("s") }
        await eventually("resume started") { requested.count == 1 }
        applyMessages([
            SSEMessage(event: "turn", id: "10", data: #"{"turn":{"id":"a","role":"assistant","text":"one","status":"running","at":1}}"#),
            SSEMessage(event: "delta", id: "11", data: #"{"turnId":"a","text":" two"}"#),
            SSEMessage(event: "status", id: "12", data: #"{"sessionId":"s","status":"idle"}"#),
        ], into: dev, "s")
        _ = await task.value
        XCTAssertEqual(dev.details["s"]?.turns?.map(\.text), ["one two"])
        XCTAssertEqual(dev.details["s"]?.status, "idle")
        XCTAssertEqual(dev.sessions.first?.status, "idle")
    }

    // MARK: 3. liveOnly / superseded sequence reset detection

    func testSummaryReturnsSequenceWhenLiveOnlyAndDetectsRestartResetDuringReconnect() async throws {
        let api = makeClient()
        let dev1 = DevStore(client: { api }, cacheURL: nil)
        defer { dev1.disconnect() }
        dev1.details["s"] = try decode(DevSession.self, #"{"id":"s","status":"idle","streamSeq":50}"#)
        let requested = AtomicCounter()
        IntegrityStubProtocol.setHandler { _ in
            requested.bump()
            return jsonReply(#"{"data":{"session":{"id":"s","status":"idle","streamSeq":3}}}"#, delay: 0.2)
        }
        let task = Task { await dev1.refreshSummary("s") }
        await eventually("summary started") { requested.count == 1 }
        dev1.apply(.status(sessionId: "s", status: "running"), to: "s")
        let seq = await task.value
        XCTAssertEqual(seq, 3, "liveOnly summary must still return server streamSeq")
        XCTAssertEqual(dev1.details["s"]?.status, "running", "Newer live status must still win")

        let dev2 = DevStore(client: { api }, cacheURL: nil)
        defer { dev2.disconnect() }
        dev2.details["s"] = try decode(DevSession.self, #"{"id":"s","status":"running","streamSeq":50,"turns":[{"id":"a","role":"assistant","text":"old","status":"running","at":1}]}"#)
        let summaries = AtomicCounter(), resumedAt = Mutex<String?>(nil)
        IntegrityStubProtocol.setHandler { req in
            if req.url?.lastPathComponent == "stream" {
                resumedAt.withLock { $0 = req.value(forHTTPHeaderField: "Last-Event-ID") }
                return sseReply("id: 5\nevent: delta\ndata: {\"turnId\":\"a\",\"text\":\" live\"}\n\n")
            }
            if req.url?.query == "limit=1&session=s" {
                summaries.bump()
                return jsonReply(#"{"data":{"session":{"id":"s","status":"running","streamSeq":3}}}"#, delay: 0.2)
            }
            return jsonReply(#"{"data":{"session":{"id":"s","status":"running","streamSeq":4,"turns":[{"id":"a","role":"assistant","text":"restarted","status":"running","at":1}]}}}"#)
        }
        dev2.follow("s", reconnecting: true)
        await eventually("reconnect summary started") { summaries.count == 1 }
        dev2.apply(.session(try decode(DevSession.self, #"{"id":"s","status":"running"}"#)), to: "s")
        await eventually("stream reopened after reset") { resumedAt.withLock { $0 } != nil }
        XCTAssertEqual(resumedAt.withLock { $0 }, "4")
        await eventually("deltas after reset") { dev2.details["s"]?.turns?.first?.text == "restarted live" }
    }

    // MARK: 4. Same-server token rotation preserves drafts, details, and disk cache

    func testSameServerTokenRotationPreservesDraftsDetailsAndDiskCache() async throws {
        let root = FileManager.default.temporaryDirectory.appending(path: "latte-rot-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: root) }
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)

        var active = makeClient("a", token: "tok-1", deviceId: "dev-same")
        let cacheURL = root.appending(path: "dev-list.json")
        let dev = DevStore(client: { active }, cacheURL: cacheURL)
        defer { dev.disconnect() }

        IntegrityStubProtocol.setHandler { req in
            req.url?.lastPathComponent == "stream"
                ? sseReply()
                : jsonReply(#"{"data":{"hosts":[],"models":[],"repos":[],"sessions":[{"id":"s","status":"idle"}]}}"#)
        }
        XCTAssertTrue(dev.resetUsageChipsStateIfTokenChanged("tok-1"))
        await dev.reload()
        XCTAssertTrue(FileManager.default.fileExists(atPath: cacheURL.path))

        let file = DevDraftAttachment(data: Data("hello".utf8), name: "note.txt", contentType: "text/plain")
        dev.details["s"] = try decode(DevSession.self, #"{"id":"s","status":"idle","turns":[{"id":"t","text":"kept","at":1}]}"#)
        dev.setComposerDraftText("Draft in progress", for: "s")
        dev.setComposerDraftFiles([file], for: "s")
        dev.ingestDailyUsageReport(UsageReport(try JSONDecoder().decode(JSONValue.self, from: Data(#"{"period":"day","totals":{"totalTokens":5}}"#.utf8))))

        active = makeClient("a", token: "tok-2", deviceId: "dev-same")
        XCTAssertTrue(dev.resetUsageChipsStateIfTokenChanged("tok-2"), "Token rotation still returns true to refresh usage")
        XCTAssertNil(dev.dailyUsageSnapshot, "Usage belongs to the rotated token")
        XCTAssertEqual(dev.composerDraftText["s"], "Draft in progress", "Draft text must survive same-server token rotation")
        XCTAssertEqual(dev.composerDraftFiles["s"]?.map(\.id), [file.id], "Draft files must survive same-server token rotation")
        XCTAssertEqual(dev.details["s"]?.turns?.map(\.text), ["kept"], "Open session details must survive token rotation")
        XCTAssertEqual(dev.sessions.map(\.id), ["s"])
        XCTAssertTrue(FileManager.default.fileExists(atPath: cacheURL.path))
    }

    // MARK: 5. locked(0) backoff floor & cross-server guards

    func testLockedZeroRespectsBackoffFloorOnListAndSessionStreams() async throws {
        let api = makeClient()
        let dev = DevStore(client: { api }, cacheURL: nil)
        defer { dev.disconnect() }
        dev.listRetryDelay = .milliseconds(150)
        dev.sessionRetryDelay = .milliseconds(150)
        dev.details["s"] = try decode(DevSession.self, #"{"id":"s","status":"idle","streamSeq":1,"turns":[]}"#)
        let listOpens = AtomicCounter(), sessionOpens = AtomicCounter()
        IntegrityStubProtocol.setHandler { req in
            if req.url?.lastPathComponent == "stream" {
                (req.url?.query == nil ? listOpens : sessionOpens).bump()
                return jsonReply(#"{"retryAfterSec":0}"#, status: 423)
            }
            if req.url?.query?.contains("session=s") == true {
                return jsonReply(#"{"data":{"session":{"id":"s","status":"idle","streamSeq":1}}}"#)
            }
            return jsonReply(#"{"data":{"hosts":[],"models":[],"repos":[],"sessions":[]}}"#)
        }
        await dev.reload()
        dev.follow("s")
        try await Task.sleep(for: .milliseconds(700))
        // Exponential backoff from 150ms: ~150ms, ~300ms, ~600ms -> never tight-loops.
        XCTAssertTrue((1...4).contains(listOpens.count), "list stream opened \(listOpens.count) times")
        XCTAssertTrue((1...4).contains(sessionOpens.count), "session stream opened \(sessionOpens.count) times")
    }

    func testStalePingAndUsageFromPreviousServerAreIgnoredAndDisconnectStopsPolling() async throws {
        let a = makeClient("a", token: "tok-a", deviceId: "d1")
        let b = makeClient("b", token: "tok-b", deviceId: "d2")
        var active: APIClient? = a
        let dev = DevStore(client: { active }, cacheURL: nil)
        defer { dev.releaseUsageChipsPolling(); dev.disconnect() }

        let pings = AtomicCounter()
        IntegrityStubProtocol.setHandler { req in
            guard req.url?.lastPathComponent == "pingHosts" else { return .init(status: 404) }
            pings.bump()
            let old = req.url?.path.hasPrefix("/a/") == true
            return jsonReply(#"{"data":{"hosts":[{"id":"\#(old ? "old" : "new")","label":"Mac","online":true}]}}"#, delay: old ? 0.2 : 0.45)
        }
        let stalePing = Task { await dev.pingHosts(force: true) }
        await eventually("old ping") { pings.count == 1 }
        dev.disconnect()
        active = b
        let freshPing = Task { await dev.pingHosts(force: true) }
        await eventually("new ping") { pings.count == 2 }
        await stalePing.value
        XCTAssertTrue(dev.hosts.isEmpty, "Old server hosts must not populate new server")
        XCTAssertTrue(dev.pingingHosts, "Old ping defer must not clear new ping's flag")
        await freshPing.value
        XCTAssertEqual(dev.hosts.map(\.id), ["new"])
        XCTAssertFalse(dev.pingingHosts)

        // Stale usage responses (success/error/unpair) from previous server are ignored.
        for (label, status, next) in [("switched", 200, b as APIClient?), ("unpaired", 200, nil), ("failed", 500, b)] {
            var currentClient: APIClient? = a
            let udev = DevStore(client: { currentClient }, cacheURL: nil)
            defer { udev.disconnect() }
            let reqs = AtomicCounter()
            IntegrityStubProtocol.setHandler { _ in
                reqs.bump()
                return jsonReply(#"{"data":{"period":"day","totals":{"totalTokens":9}}}"#, status: status, delay: 0.2)
            }
            let stale = Task { await udev.loadUsageChips(force: true) }
            await eventually("usage started") { reqs.count >= 1 }
            currentClient = next
            await stale.value
            XCTAssertNil(udev.dailyUsageSnapshot, label)
            XCTAssertNil(udev.usageRefreshError, label)
            XCTAssertFalse(udev.refreshingUsage, label)
        }

        // Disconnect stops usage polling even while outgoing client is still readable.
        active = a
        let pollDev = DevStore(client: { active }, cacheURL: nil)
        defer { pollDev.releaseUsageChipsPolling(); pollDev.disconnect() }
        XCTAssertTrue(pollDev.resetUsageChipsStateIfTokenChanged("tok-a"))
        pollDev.retainUsageChipsPolling(triggerImmediate: false)
        XCTAssertTrue(pollDev.isUsageChipsPollingActive)
        pollDev.disconnect()
        XCTAssertFalse(pollDev.isUsageChipsPollingActive, "disconnect() must stop polling even if client() is still non-nil")
    }
}
