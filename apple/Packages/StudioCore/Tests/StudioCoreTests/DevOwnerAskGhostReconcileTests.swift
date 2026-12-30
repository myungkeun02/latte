import XCTest
@testable import StudioCore

/// Stub transport answering `GET views/devstudio?asks=1` with a configurable list (optionally blocking mid-flight).
private final class GhostAskStubProtocol: URLProtocol, @unchecked Sendable {
    nonisolated(unsafe) static var handler: (@Sendable (URLRequest) throws -> (HTTPURLResponse, Data))?
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        guard let handler = Self.handler else {
            client?.urlProtocol(self, didFailWithError: URLError(.badServerResponse))
            return
        }
        do {
            let (resp, data) = try handler(request)
            client?.urlProtocol(self, didReceive: resp, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: data)
            client?.urlProtocolDidFinishLoading(self)
        } catch {
            client?.urlProtocol(self, didFailWithError: error)
        }
    }
    override func stopLoading() {}
}

private final class GhostAskServer: @unchecked Sendable {
    private let lock = NSLock()
    private var _asksJSON = "[]"
    private var _queries: [String] = []
    private var _started = 0
    private var _detailJSON = "null"
    /// When set, the `?asks=1` handler blocks until signalled (to simulate a live event racing an in-flight poll).
    var gate: DispatchSemaphore?

    var asksJSON: String {
        get { lock.lock(); defer { lock.unlock() }; return _asksJSON }
        set { lock.lock(); _asksJSON = newValue; lock.unlock() }
    }
    /// Session JSON answered for `?session=<id>` detail/summary requests.
    var detailJSON: String {
        get { lock.lock(); defer { lock.unlock() }; return _detailJSON }
        set { lock.lock(); _detailJSON = newValue; lock.unlock() }
    }
    var queries: [String] { lock.lock(); defer { lock.unlock() }; return _queries }
    var started: Int { lock.lock(); defer { lock.unlock() }; return _started }

    func handle(_ req: URLRequest) -> (HTTPURLResponse, Data) {
        let url = req.url!
        let query = url.query ?? ""
        lock.lock()
        _queries.append(query)
        _started += 1
        let body = _asksJSON
        let detail = _detailJSON
        let gate = self.gate
        lock.unlock()
        _ = gate?.wait(timeout: .now() + 5)
        let resp = HTTPURLResponse(url: url, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: ["Content-Type": "application/json"])!
        if query.contains("asks=1") {
            return (resp, Data(#"{"ok":true,"data":{"asks":\#(body)}}"#.utf8))
        }
        if query.contains("session=") {
            return (resp, Data(#"{"ok":true,"data":{"session":\#(detail)}}"#.utf8))
        }
        return (resp, Data(#"{"ok":true,"data":{}}"#.utf8))
    }
}

@MainActor
private final class ClientBox {
    var api: APIClient?
}

@MainActor
final class DevOwnerAskGhostReconcileTests: XCTestCase {
    private func makeClient(_ server: GhostAskServer) -> APIClient {
        GhostAskStubProtocol.handler = { req in server.handle(req) }
        let cfg = URLSessionConfiguration.ephemeral
        cfg.protocolClasses = [GhostAskStubProtocol.self]
        return APIClient(
            config: ServerConfig(baseURL: URL(string: "http://127.0.0.1:9999")!, token: "tok", deviceId: "d1", deviceName: "Test"),
            session: URLSession(configuration: cfg)
        )
    }

    private func decodeSession(_ json: String) throws -> DevSession {
        try AXJSON.decoder.decode(DevSession.self, from: Data(json.utf8))
    }

    private func askJSON(_ id: String, session: String, host: String, state: String = "pending", question: String = "질문") -> String {
        #"{"id":"\#(id)","question":"\#(question)","state":"\#(state)","sessionId":"\#(session)","host":"\#(host)","at":"2026-12-15T10:00:00.000Z"}"#
    }

    /// A session (and its cached detail) on `host` whose detail holds pending asks: 1 top-level + 2 inside turns.
    private func ghostSession(_ id: String, host: String, askIds: [String]) throws -> DevSession {
        try decodeSession(ghostSessionJSON(id, host: host, askIds: askIds))
    }

    private func ghostSessionJSON(_ id: String, host: String, askIds: [String]) -> String {
        let top = askIds.first.map { askJSON($0, session: id, host: host) } ?? ""
        let inTurns = askIds.dropFirst().map { askJSON($0, session: id, host: host) }.joined(separator: ",")
        return """
        {
          "id": "\(id)", "host": "\(host)", "source": "studio", "title": "세션 \(id)",
          "repoName": "demo-app", "repoPath": "/r", "model": "claude:opus", "status": "idle",
          "updatedAt": "2026-12-15T10:00:00.000Z", "turnCount": 1, "lastLine": "질문 대기",
          "openAsks": \(askIds.count),
          "latestAsk": \(askIds.last.map { askJSON($0, session: id, host: host) } ?? "null"),
          "waiting": {"kind": "owner_ask", "id": "\(askIds.last ?? "")", "title": "질문", "count": \(askIds.count)},
          "ownerAsks": [\(top)],
          "turns": [{"id": "\(id)-t1", "role": "assistant", "text": "물어볼게요", "at": "2026-12-15T10:00:00.000Z", "status": "done",
                     "ownerAsks": [\(inTurns)]}]
        }
        """
    }

    private func allCachedAsks(_ dev: DevStore, _ sid: String) -> [DevOwnerAsk] {
        let d = dev.details[sid]
        return (d?.ownerAsks ?? []) + (d?.turns ?? []).flatMap { $0.ownerAsks ?? [] }
    }

    /// Store with `sessions` upserted and their details cached while offline (no auto `?asks=1` tasks), then the client attached.
    private func makeStore(_ server: GhostAskServer, sessions: [DevSession]) -> DevStore {
        let box = ClientBox()
        let dev = DevStore(client: { box.api }, cacheURL: nil)
        for s in sessions {
            dev.upsert(s)
            dev.details[s.id] = s
        }
        box.api = makeClient(server)
        return dev
    }

    // MARK: - Ghost cards

    /// Cached detail with 3 pending asks + server `?asks=1` → `[]`: no ghost cards anywhere, caches marked expired.
    func testEmptyServerAsksExpiresCachedDetailGhosts() async throws {
        let server = GhostAskServer()
        let sid = "mac-node/studio:ghost"
        let s = try ghostSession(sid, host: "mac-node", askIds: ["ask-g1", "ask-g2", "ask-g3"])
        let dev = makeStore(server, sessions: [s])

        // Before the authoritative load the cached detail asks surface (pre-existing fallback behavior).
        XCTAssertEqual(Set(dev.effectiveOpenAsks.map(\.id)), ["ask-g1", "ask-g2", "ask-g3"])

        server.asksJSON = "[]"
        await dev.loadOpenAsks()

        XCTAssertEqual(dev.effectiveOpenAsks, [])
        XCTAssertEqual(dev.openAsks(for: sid), [])
        let row = try XCTUnwrap(dev.sessions.first(where: { $0.id == sid }))
        XCTAssertNil(dev.latestOpenAsk(for: row))
        XCTAssertEqual(dev.openAskCount(for: row), 0)
        XCTAssertNil(row.latestAsk)
        XCTAssertNil(row.waiting)
        XCTAssertNil(row.openAsks)
        XCTAssertEqual(row.openAskCount, 0)
        let cached = allCachedAsks(dev, sid)
        XCTAssertEqual(cached.count, 3)
        XCTAssertTrue(cached.allSatisfy(\.isExpired), "stale cached asks must be marked non-pending: \(cached.map(\.state))")
        XCTAssertNil(dev.details[sid]?.latestAsk)
        XCTAssertTrue(dev.extraAsks(for: sid).allSatisfy { !$0.isPending })

        // Re-opening the session brings back a detail that still says `pending` (e.g. devnode transcript after restart):
        // it must not resurrect while `?asks=1` stays authoritative, and the next poll re-expires it.
        dev.details[sid] = s
        XCTAssertEqual(dev.effectiveOpenAsks, [])
        XCTAssertEqual(dev.openAsks(for: sid), [])
        await dev.loadOpenAsks()
        XCTAssertTrue(allCachedAsks(dev, sid).allSatisfy(\.isExpired))
        XCTAssertEqual(dev.effectiveOpenAsks, [])
    }

    /// Asks the server still lists stay visible and are enriched; only the missing ones are expired.
    func testServerListKeepsListedAsksAndExpiresOnlyMissing() async throws {
        let server = GhostAskServer()
        let sid = "mac-node/studio:mixed"
        let dev = makeStore(server, sessions: [try ghostSession(sid, host: "mac-node", askIds: ["ask-m1", "ask-m2"])])

        server.asksJSON = "[\(askJSON("ask-m2", session: sid, host: "mac-node", question: "남은 질문"))]"
        await dev.loadOpenAsks()

        XCTAssertEqual(dev.effectiveOpenAsks.map(\.id), ["ask-m2"])
        XCTAssertEqual(dev.openAsks(for: sid).map(\.id), ["ask-m2"])
        let row = try XCTUnwrap(dev.sessions.first(where: { $0.id == sid }))
        XCTAssertEqual(dev.openAskCount(for: row), 1)
        XCTAssertEqual(dev.latestOpenAsk(for: row)?.id, "ask-m2")
        XCTAssertEqual(row.openAsks, 1)
        let cached = Dictionary(uniqueKeysWithValues: allCachedAsks(dev, sid).map { ($0.id, $0.state) })
        XCTAssertEqual(cached["ask-m1"], "expired")
        XCTAssertEqual(cached["ask-m2"], "pending")
    }

    // MARK: - Live SSE

    /// After an authoritative `[]`, a live `owner_ask` (pending) shows immediately; `expired`/`answered` removes it immediately.
    func testLiveOwnerAskAfterAuthoritativeLoad() async throws {
        let server = GhostAskServer()
        let sid = "mac-node/studio:live"
        let dev = makeStore(server, sessions: [try ghostSession(sid, host: "mac-node", askIds: ["ask-old"])])
        server.asksJSON = "[]"
        await dev.loadOpenAsks()
        XCTAssertEqual(dev.effectiveOpenAsks, [])

        let live = DevOwnerAsk(id: "ask-live", question: "새 질문", state: "pending", sessionId: sid, host: "mac-node")
        dev.apply(.ownerAsk(turnId: "\(sid)-t1", ask: live), to: sid)
        XCTAssertEqual(dev.effectiveOpenAsks.map(\.id), ["ask-live"])
        XCTAssertEqual(dev.openAsks.map(\.id), ["ask-live"])
        XCTAssertEqual(dev.openAsks(for: sid).map(\.id), ["ask-live"])

        var expired = live
        expired.state = "expired"
        dev.apply(.ownerAsk(turnId: "\(sid)-t1", ask: expired), to: sid)
        XCTAssertEqual(dev.effectiveOpenAsks, [])

        let live2 = DevOwnerAsk(id: "ask-live2", question: "또 질문", state: "pending", sessionId: sid, host: "mac-node")
        dev.apply(.ownerAsk(turnId: "\(sid)-t1", ask: live2), to: sid)
        XCTAssertEqual(dev.effectiveOpenAsks.map(\.id), ["ask-live2"])
        var answered = live2
        answered.state = "answered"
        answered.answer = "좋아요"
        dev.apply(.ownerAsk(turnId: "\(sid)-t1", ask: answered), to: sid)
        XCTAssertEqual(dev.effectiveOpenAsks, [])

        // A live pending event for an ask this client had locally expired revives it at once.
        let revived = DevOwnerAsk(id: "ask-old", question: "질문", state: "pending", sessionId: sid, host: "mac-node")
        dev.apply(.ownerAsk(turnId: "\(sid)-t1", ask: revived), to: sid)
        XCTAssertEqual(dev.effectiveOpenAsks.map(\.id), ["ask-old"])
        XCTAssertEqual(allCachedAsks(dev, sid).first(where: { $0.id == "ask-old" })?.state, "pending")
    }

    /// A live `owner_ask` arriving while a `?asks=1` poll is in flight is not undone by the poll's older snapshot.
    func testInFlightPollDoesNotUndoLiveOwnerAsk() async throws {
        let server = GhostAskServer()
        let sid = "mac-node/studio:race"
        let dev = makeStore(server, sessions: [try ghostSession(sid, host: "mac-node", askIds: ["ask-stale"])])
        server.asksJSON = "[]"
        let gate = DispatchSemaphore(value: 0)
        server.gate = gate

        let poll = Task { await dev.loadOpenAsks() }
        for _ in 0..<200 where server.started == 0 { try await Task.sleep(nanoseconds: 10_000_000) }
        XCTAssertEqual(server.started, 1)

        let live = DevOwnerAsk(id: "ask-race", question: "레이스", state: "pending", sessionId: sid, host: "mac-node")
        dev.apply(.ownerAsk(turnId: "\(sid)-t1", ask: live), to: sid)
        gate.signal()
        await poll.value

        XCTAssertEqual(dev.effectiveOpenAsks.map(\.id), ["ask-race"], "live ask must survive the older poll snapshot")
        let cached = Dictionary(uniqueKeysWithValues: allCachedAsks(dev, sid).map { ($0.id, $0.state) })
        XCTAssertEqual(cached["ask-stale"], "expired")
        XCTAssertEqual(cached["ask-race"], "pending")
    }

    /// If the server lists an ask again (e.g. a transient devnode error made it answer `[]`), the local expiry is undone.
    func testLocallyExpiredAskRevivedWhenServerListsItAgain() async throws {
        let server = GhostAskServer()
        let sid = "mac-node/studio:flaky"
        let dev = makeStore(server, sessions: [try ghostSession(sid, host: "mac-node", askIds: ["ask-f1"])])
        server.asksJSON = "[]"
        await dev.loadOpenAsks()
        XCTAssertEqual(dev.effectiveOpenAsks, [])

        server.asksJSON = "[\(askJSON("ask-f1", session: sid, host: "mac-node"))]"
        await dev.loadOpenAsks()
        XCTAssertEqual(dev.effectiveOpenAsks.map(\.id), ["ask-f1"])
        XCTAssertEqual(allCachedAsks(dev, sid).first?.state, "pending")
    }

    // MARK: - Host scoping

    /// Scoped `loadOpenAsks(host: "mac-node")` → `[]` clears mac-node ghosts but keeps build-mini's pending asks.
    func testScopedLoadOnlyReconcilesQueriedHost() async throws {
        let server = GhostAskServer()
        let devSid = "mac-node/studio:a"
        let okSid = "build-mini/studio:b"
        let dev = makeStore(server, sessions: [
            try ghostSession(devSid, host: "mac-node", askIds: ["ask-d1", "ask-d2"]),
            try ghostSession(okSid, host: "build-mini", askIds: ["ask-o1", "ask-o2"]),
        ])
        // build-mini's asks were loaded earlier (one listed by the server, one only in the cached detail).
        dev.openAsks = [DevOwnerAsk(id: "ask-o2", question: "질문", sessionId: okSid, host: "build-mini")]

        server.asksJSON = "[]"
        await dev.loadOpenAsks(host: "mac-node")
        XCTAssertTrue(server.queries.last?.contains("host=mac-node") == true)

        XCTAssertEqual(dev.openAsks(for: devSid), [])
        XCTAssertEqual(Set(dev.effectiveOpenAsks.map(\.id)), ["ask-o1", "ask-o2"])
        XCTAssertEqual(dev.openAsks.map(\.id), ["ask-o2"])
        XCTAssertTrue(allCachedAsks(dev, devSid).allSatisfy(\.isExpired))
        XCTAssertTrue(allCachedAsks(dev, okSid).allSatisfy(\.isPending))
        let okRow = try XCTUnwrap(dev.sessions.first(where: { $0.id == okSid }))
        XCTAssertEqual(okRow.openAsks, 2)
        XCTAssertEqual(dev.openAskCount(for: okRow), 2)
        XCTAssertNotNil(okRow.latestAsk)
    }

    /// The hub answers `[]` for offline hosts, so a global load must not wipe an offline host's asks.
    func testGlobalLoadKeepsOfflineHostAsks() async throws {
        let server = GhostAskServer()
        let devSid = "mac-node/studio:a"
        let okSid = "build-mini/studio:b"
        let dev = makeStore(server, sessions: [
            try ghostSession(devSid, host: "mac-node", askIds: ["ask-d1"]),
            try ghostSession(okSid, host: "build-mini", askIds: ["ask-o1"]),
        ])
        dev.hosts = [DevHost(id: "mac-node", label: "개발 맥", online: true), DevHost(id: "build-mini", label: "오키 미니", online: false)]
        dev.openAsks = [DevOwnerAsk(id: "ask-o1", question: "질문", sessionId: okSid, host: "build-mini")]

        server.asksJSON = "[]"
        await dev.loadOpenAsks()

        XCTAssertEqual(dev.effectiveOpenAsks.map(\.id), ["ask-o1"])
        XCTAssertEqual(dev.openAsks.map(\.id), ["ask-o1"])
        XCTAssertTrue(allCachedAsks(dev, okSid).allSatisfy(\.isPending))
        XCTAssertTrue(allCachedAsks(dev, devSid).allSatisfy(\.isExpired))
        let okRow = try XCTUnwrap(dev.sessions.first(where: { $0.id == okSid }))
        XCTAssertEqual(dev.openAskCount(for: okRow), 1)
    }

    // MARK: - Older servers

    /// Older servers without an `asks` field keep the cached-detail / summary fallback.
    func testOldServerWithoutAsksFieldKeepsDetailFallback() async throws {
        let box = ClientBox()
        let dev = DevStore(client: { box.api }, cacheURL: nil)
        let sid = "server/studio:legacy"
        let s = try ghostSession(sid, host: "server", askIds: ["ask-l1", "ask-l2"])
        dev.upsert(s)
        dev.details[sid] = s
        GhostAskStubProtocol.handler = { req in
            let resp = HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: ["Content-Type": "application/json"])!
            return (resp, Data(#"{"ok":true,"data":{"hosts":[],"models":[],"repos":[],"sessions":[]}}"#.utf8))
        }
        let cfg = URLSessionConfiguration.ephemeral
        cfg.protocolClasses = [GhostAskStubProtocol.self]
        box.api = APIClient(
            config: ServerConfig(baseURL: URL(string: "http://127.0.0.1:9999")!, token: "tok", deviceId: "d1", deviceName: "Test"),
            session: URLSession(configuration: cfg)
        )

        await dev.loadOpenAsks()

        XCTAssertEqual(Set(dev.effectiveOpenAsks.map(\.id)), ["ask-l1", "ask-l2"])
        XCTAssertEqual(dev.openAsks(for: sid).count, 2)
        let row = try XCTUnwrap(dev.sessions.first(where: { $0.id == sid }))
        XCTAssertEqual(dev.openAskCount(for: row), 2)
        XCTAssertTrue(allCachedAsks(dev, sid).allSatisfy(\.isPending))
    }

    // MARK: - Review round 1 regressions

    /// An unchanged summary repeating an existing pending ask during an in-flight poll is not a live event:
    /// the empty `?asks=1` answer still clears it (no ghost until some later, uncontended poll).
    func testRepeatedSummaryDuringInFlightPollDoesNotKeepGhost() async throws {
        let server = GhostAskServer()
        let sid = "mac-node/studio:repeat"
        let s = try ghostSession(sid, host: "mac-node", askIds: ["ask-b"])
        let dev = makeStore(server, sessions: [s])
        XCTAssertEqual(dev.openAsks.map(\.id), ["ask-b"])
        server.asksJSON = "[]"
        let gate = DispatchSemaphore(value: 0)
        server.gate = gate

        let poll = Task { await dev.loadOpenAsks() }
        for _ in 0..<200 where server.started == 0 { try await Task.sleep(nanoseconds: 10_000_000) }
        XCTAssertEqual(server.started, 1)
        dev.upsert(s)  // same summary, same latestAsk: no follow-up `?asks=1` gets scheduled
        gate.signal()
        await poll.value
        server.gate = nil

        XCTAssertEqual(server.started, 1)
        XCTAssertEqual(dev.effectiveOpenAsks, [])
        XCTAssertEqual(dev.openAsks, [])
        XCTAssertTrue(allCachedAsks(dev, sid).allSatisfy(\.isExpired))
        // Later repeats of the stale summary do not bring it back either.
        dev.upsert(s)
        XCTAssertEqual(dev.effectiveOpenAsks, [])
    }

    /// The snapshot answer itself must keep an ask first seen after the request started.
    func testAskFirstSeenAfterRequestStartIsKeptBySnapshot() async throws {
        let server = GhostAskServer()
        let box = ClientBox()
        let dev = DevStore(client: { box.api }, cacheURL: nil)
        box.api = makeClient(server)
        server.asksJSON = "[]"
        let gate = DispatchSemaphore(value: 0)
        server.gate = gate

        let poll = Task { await dev.loadOpenAsks() }
        for _ in 0..<200 where server.started == 0 { try await Task.sleep(nanoseconds: 10_000_000) }
        // Simulate a summary-sourced ask (not a live `owner_ask` event) landing mid-flight without scheduling another poll.
        box.api = nil
        dev.upsert(try ghostSession("mac-node/studio:late", host: "mac-node", askIds: ["ask-late"]))
        box.api = makeClient(server)
        gate.signal()
        await poll.value

        XCTAssertEqual(dev.effectiveOpenAsks.map(\.id), ["ask-late"])
    }

    /// Scoped `loadOpenAsks(host: "mac-node")` keeps build-mini rows whose only signal is `waiting.kind == "owner_ask"`.
    func testScopedLoadKeepsOtherHostWaitingOnlyAsk() async throws {
        let server = GhostAskServer()
        let ok = try decodeSession("""
        {
          "id": "build-mini/studio:w", "host": "build-mini", "source": "studio", "title": "대기 세션",
          "repoName": "demo-app", "repoPath": "/r", "model": "claude:opus", "status": "running",
          "updatedAt": "2026-12-15T10:00:00.000Z", "turnCount": 1, "lastLine": "질문",
          "waiting": {"kind": "owner_ask", "id": "ask-w", "title": "어떻게 할까요?", "count": 1}
        }
        """)
        let dev = makeStore(server, sessions: [])
        dev.upsert(ok)
        XCTAssertEqual(dev.effectiveOpenAsks.map(\.id), ["ask-w"])

        server.asksJSON = "[]"
        await dev.loadOpenAsks(host: "mac-node")

        XCTAssertEqual(dev.effectiveOpenAsks.map(\.id), ["ask-w"])
        let row = try XCTUnwrap(dev.sessions.first(where: { $0.id == ok.id }))
        XCTAssertEqual(dev.openAskCount(for: row), 1)
        XCTAssertEqual(dev.latestOpenAsk(for: row)?.id, "ask-w")
        XCTAssertNotNil(row.waiting)

        // Once a global load covers build-mini and drops it, the waiting-only ask is gone too.
        await dev.loadOpenAsks()
        XCTAssertEqual(dev.effectiveOpenAsks, [])
        XCTAssertNil(dev.sessions.first(where: { $0.id == ok.id })?.waiting)
    }

    /// A detail re-fetched with stale `pending` asks after an empty `?asks=1` stays expired inside the session view too.
    func testReloadedStaleDetailStaysExpiredInSessionView() async throws {
        let server = GhostAskServer()
        let sid = "mac-node/studio:reload"
        let json = ghostSessionJSON(sid, host: "mac-node", askIds: ["ask-r1", "ask-r2"])
        let s = try decodeSession(json)
        let dev = makeStore(server, sessions: [s])
        server.asksJSON = "[]"
        await dev.loadOpenAsks()
        XCTAssertEqual(dev.effectiveOpenAsks, [])

        // Real load path: the server's summary still says pending (top-level ownerAsks + latestAsk).
        server.detailJSON = json
        await dev.refreshSummary(sid)
        XCTAssertTrue((dev.details[sid]?.ownerAsks ?? []).allSatisfy(\.isExpired))
        XCTAssertNil(dev.details[sid]?.latestAsk)
        XCTAssertTrue(dev.extraAsks(for: sid).allSatisfy { !$0.isPending }, "\(dev.extraAsks(for: sid).map(\.state))")
        XCTAssertEqual(dev.effectiveOpenAsks, [])

        // Even a detail injected wholesale (bypassing loaders) never surfaces a pending extra card.
        dev.details[sid] = s
        XCTAssertTrue(dev.extraAsks(for: sid).allSatisfy { !$0.isPending })
        XCTAssertEqual(dev.effectiveOpenAsks, [])
    }
}
