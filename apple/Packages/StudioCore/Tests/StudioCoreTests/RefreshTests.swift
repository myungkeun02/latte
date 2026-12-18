import XCTest
@testable import StudioCore

/// Answers requests to http://stub.test from a route table (path, or path?query), optionally late or as an open stream.
final class StubURLProtocol: URLProtocol, @unchecked Sendable {
    struct Reply: Sendable {
        var status = 200
        var body = "{}"
        var delay: Double = 0
        /// Send the headers and keep the response open (an SSE stream).
        var keepOpen = false
    }
    nonisolated(unsafe) static var routes: [String: Reply] = [:]
    nonisolated(unsafe) static var hits: [String] = []
    static let lock = NSLock()
    static let registered: Void = { URLProtocol.registerClass(StubURLProtocol.self) }()

    static func reset(_ r: [String: Reply]) {
        _ = registered
        SSE.defaultSessionOverride = .shared
        lock.withLock { routes = r; hits = [] }
    }
    static func count(_ path: String) -> Int { lock.withLock { hits.filter { $0 == path }.count } }

    override class func canInit(with request: URLRequest) -> Bool { request.url?.host == "stub.test" }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        let url = request.url!
        let path = url.path.replacingOccurrences(of: "/m/v1/app/", with: "")
        let full = url.query.map { "\(path)?\($0)" } ?? path
        let reply = Self.lock.withLock { () -> Reply? in
            Self.hits.append(path)
            return Self.routes[full] ?? Self.routes[path]
        } ?? Reply(status: 404, body: "")
        nonisolated(unsafe) let proto = self
        let send: @Sendable () -> Void = {
            let type = reply.keepOpen ? "text/event-stream" : "application/json"
            let resp = HTTPURLResponse(url: url, statusCode: reply.status, httpVersion: nil, headerFields: ["Content-Type": type])!
            proto.client?.urlProtocol(proto, didReceive: resp, cacheStoragePolicy: .notAllowed)
            if reply.keepOpen { proto.client?.urlProtocol(proto, didLoad: Data(": ok\n\n".utf8)); return }
            proto.client?.urlProtocol(proto, didLoad: Data(reply.body.utf8))
            proto.client?.urlProtocolDidFinishLoading(proto)
        }
        if reply.delay > 0 { DispatchQueue.global().asyncAfter(deadline: .now() + reply.delay, execute: send) } else { send() }
    }

    override func stopLoading() {}
}

@MainActor
final class RefreshTests: XCTestCase {
    override func tearDown() {
        SSE.defaultSessionOverride = nil
        super.tearDown()
    }
    let config = ServerConfig(baseURL: URL(string: "http://stub.test")!, token: "t", deviceId: "test", deviceName: "test")

    func event(_ json: String) -> AppEvent { try! AXJSON.decoder.decode(AppEvent.self, from: Data(json.utf8)) }
    func card(_ id: String, seq: Int) -> AppEvent {
        event(#"{"type":"card","seq":\#(seq),"at":"2026-12-02T01:00:00Z","cardId":"\#(id)","summary":"s","channel":"결재"}"#)
    }
    func waitUntil(_ cond: @escaping () -> Bool) async {
        var tries = 0
        while !cond() && tries < 150 { tries += 1; try? await Task.sleep(for: .milliseconds(20)) }
    }

    private func approvalStore() -> AppStore {
        let cache = EventCache(directory: FileManager.default.temporaryDirectory.appending(path: UUID().uuidString))
        let store = AppStore(cache: cache, loadCredentials: { nil })
        store.adopt(config)
        return store
    }

    func testCardAnswerBlocksConflictingTapAndAllowsRetry() async {
        StubURLProtocol.reset(["cards/c": .init(body: #"{"state":"open"}"#, delay: 0.3)])
        let store = approvalStore()
        let first = Task { await store.answerCard("c", ["option": .string("approve")]) }
        await waitUntil { StubURLProtocol.count("cards/c") == 1 }
        let second = await store.answerCard("c", ["option": .string("deny")])
        let result = await first.value
        XCTAssertNil(second)
        XCTAssertEqual(result?.state, "open")
        XCTAssertEqual(StubURLProtocol.count("cards/c"), 1)
        XCTAssertNil(store.lastError)
        _ = await store.answerCard("c", ["text": .string("follow-up")])
        XCTAssertEqual(StubURLProtocol.count("cards/c"), 2)
    }

    func testCardAnswerCannotRemoveNewerForm() async {
        StubURLProtocol.reset(["cards/c": .init(body: #"{"state":"approved"}"#, delay: 0.3)])
        let store = approvalStore()
        store.ingest(card("c", seq: 1), live: false)
        let first = Task { await store.answerCard("c", [:]) }
        await waitUntil { StubURLProtocol.count("cards/c") == 1 }
        store.ingest(card("c", seq: 2), live: false)
        _ = await first.value
        XCTAssertEqual(store.openCards["c"]?.seq, 2)
    }

    func testCardGoneFromPreviousServerDoesNotAffectNewServer() async {
        StubURLProtocol.reset(["cards/c": .init(status: 410, delay: 0.3)])
        let store = approvalStore()
        store.ingest(card("c", seq: 1), live: false)
        let first = Task { await store.answerCard("c", [:]) }
        await waitUntil { StubURLProtocol.count("cards/c") == 1 }
        store.adopt(ServerConfig(baseURL: config.baseURL, token: "new", deviceId: "other", deviceName: "test"))
        store.ingest(card("c", seq: 1), live: false)
        _ = await first.value
        XCTAssertEqual(store.openCards["c"]?.seq, 1)
        XCTAssertNil(store.lastError)
    }

    func testCardHistoryCannotReopenOrReplaceNewerCard() {
        let store = approvalStore()
        store.ingest(event(#"{"type":"card_closed","seq":5,"at":"2026-12-02T01:00:00Z","cardId":"closed","state":"approved"}"#), live: false)
        store.ingest(card("closed", seq: 2), live: false)
        XCTAssertNil(store.openCards["closed"])
        XCTAssertEqual(store.timeline("결재").first?.seq, 2)
        store.ingest(card("form", seq: 8), live: false)
        store.ingest(card("form", seq: 4), live: false)
        XCTAssertEqual(store.openCards["form"]?.seq, 8)
        XCTAssertEqual(store.timeline("결재").map(\.seq), [2, 8])
    }

    /// A refresh that is let go (task cancelled) surfaces as CancellationError, which screens ignore — not a "취소됨" toast.
    func testCancelledRequestThrowsCancellationError() async throws {
        StubURLProtocol.reset(["status": .init(delay: 1)])
        let client = APIClient(config: config)
        let t = Task { try await client.get("status", as: OKResponse.self) }
        try await Task.sleep(for: .milliseconds(100))
        t.cancel()
        do { _ = try await t.value; XCTFail("expected a cancellation") }
        catch { XCTAssertTrue(error is CancellationError, "got \(error)") }
    }

    /// The root view's start() and the foreground resume() run together at launch: only one stream may open,
    /// and the connection turns live only once the server accepted it.
    func testConcurrentStartOpensOneStream() async {
        StubURLProtocol.reset(["stream": .init(keepOpen: true)])
        let s = AppStore(cache: EventCache(groupId: nil))
        s.adopt(config)
        async let a: () = s.start()
        async let b: () = s.start()
        async let c: () = s.resume()
        _ = await (a, b, c)
        await waitUntil { s.connection == .live }
        XCTAssertEqual(s.connection, .live)
        XCTAssertEqual(s.streamsOpened, 1)
        XCTAssertEqual(StubURLProtocol.count("stream"), 1)
        XCTAssertEqual(StubURLProtocol.count("capabilities"), 1)
        s.stop()
    }

    /// A card that arrives over the stream while the approvals list loads is newer than the list: it stays.
    func testReloadApprovalsKeepsCardsNewerThanSnapshot() async throws {
        StubURLProtocol.reset(["views/approvals": .init(body: #"{"data":{"cards":[]}}"#, delay: 0.3)])
        let s = AppStore(cache: EventCache(groupId: nil))
        s.adopt(config)
        s.ingest(card("old", seq: 4), live: false)
        let t = Task { await s.reloadApprovals() }
        try await Task.sleep(for: .milliseconds(100))
        s.ingest(card("new", seq: 9), live: true)
        await t.value
        XCTAssertNil(s.openCards["old"])
        XCTAssertNotNil(s.openCards["new"])
    }

    /// The 15 s devorg poll that started before a pin must not put the unpinned org back.
    func testOrgPollDoesNotUndoChange() async throws {
        StubURLProtocol.reset([
            "views/devorg": .init(body: #"{"data":{"org":{}}}"#, delay: 0.3),
            "views/devorg/set": .init(body: #"{"data":{"org":{"pinned":["s1"]}}}"#),
        ])
        let cfg = config
        let dev = DevStore(client: { APIClient(config: cfg) })
        dev.org.names = ["k": "n"] // not empty: loadOrg skips the disk cache
        let poll = Task { await dev.loadOrg() }
        try await Task.sleep(for: .milliseconds(50))
        await dev.pin("s1", true)
        await poll.value
        XCTAssertEqual(dev.org.pinned, ["s1"])
    }

    func session(_ id: String) -> String {
        #"{"id":"\#(id)","source":"claude-code","title":"t","repoName":"r","repoPath":"/x","model":"m","status":"idle","updatedAt":"2026-12-01T00:00:00.000Z","turnCount":1,"lastLine":"hi"}"#
    }
    func list(_ ids: [String], cursor: String? = nil) -> String {
        #"{"sessions":[\#(ids.map(session).joined(separator: ","))]\#(cursor.map { #","nextCursor":"\#($0)""# } ?? "")}"#
    }

    /// An older reload that answers after a newer one is dropped, and `loading` belongs to the newest.
    func testDevReloadDropsStaleAnswer() async throws {
        StubURLProtocol.reset([
            "views/devstudio?limit=60&q=old": .init(body: #"{"data":\#(list(["a"]))}"#, delay: 0.3),
            "views/devstudio?limit=60": .init(body: #"{"data":\#(list(["b"]))}"#),
        ])
        let cfg = config
        let dev = DevStore(client: { APIClient(config: cfg) })
        dev.query = "old"
        let slow = Task { await dev.reload() }
        try await Task.sleep(for: .milliseconds(50))
        dev.query = ""
        await dev.reload()
        await slow.value
        XCTAssertEqual(dev.sessions.map(\.id), ["b"])
        XCTAssertFalse(dev.loading)
        XCTAssertFalse(dev.listFiltered)
    }

    /// A background refresh of the same list keeps the pages loaded below the first one.
    func testRefreshKeepsLoadedPages() throws {
        let dev = DevStore(client: { nil })
        func decode(_ s: String) throws -> DevStudioList { try AXJSON.decoder.decode(DevStudioList.self, from: Data(s.utf8)) }
        dev.apply(try decode(list(["1", "2", "3"], cursor: "c1")), append: false)
        dev.apply(try decode(list(["4", "5"], cursor: "c2")), append: true)
        dev.apply(try decode(list(["0", "1", "2"], cursor: "c1")), append: false, keepLoaded: true)
        XCTAssertEqual(dev.sessions.map(\.id), ["0", "1", "2", "3", "4", "5"])
        XCTAssertEqual(dev.nextCursor, "c2")
        dev.apply(try decode(list(["0", "1"], cursor: "c1")), append: false)
        XCTAssertEqual(dev.sessions.map(\.id), ["0", "1"])
        XCTAssertEqual(dev.nextCursor, "c1")
    }
}
