import Foundation
import XCTest
@testable import StudioCore

final class PerfSafetyAuditTests: XCTestCase {
    private final class MockProtocol: URLProtocol {
        private static let lock = NSLock()
        nonisolated(unsafe) private static var _handler: (@Sendable (URLRequest) throws -> (HTTPURLResponse, Data))?

        static func setHandler(_ handler: (@Sendable (URLRequest) throws -> (HTTPURLResponse, Data))?) {
            lock.withLock { _handler = handler }
        }

        private static func currentHandler() -> (@Sendable (URLRequest) throws -> (HTTPURLResponse, Data))? {
            lock.withLock { _handler }
        }

        override class func canInit(with request: URLRequest) -> Bool { true }
        override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

        override func startLoading() {
            guard let h = Self.currentHandler() else {
                client?.urlProtocol(self, didFailWithError: URLError(.badServerResponse))
                return
            }
            let req = request
            nonisolated(unsafe) let proto = self
            DispatchQueue.global().async {
                do {
                    let (resp, data) = try h(req)
                    proto.client?.urlProtocol(proto, didReceive: resp, cacheStoragePolicy: .notAllowed)
                    if !data.isEmpty {
                        proto.client?.urlProtocol(proto, didLoad: data)
                    }
                    proto.client?.urlProtocolDidFinishLoading(proto)
                } catch {
                    proto.client?.urlProtocol(proto, didFailWithError: error)
                }
            }
        }

        override func stopLoading() {}
    }

    override func tearDown() {
        MockProtocol.setHandler(nil)
        super.tearDown()
    }

    private func makeMockSession() -> URLSession {
        let cfg = URLSessionConfiguration.ephemeral
        cfg.protocolClasses = [MockProtocol.self]
        return URLSession(configuration: cfg)
    }

    private func makeClient(base: String = "https://ax.local", token: String = "tok-a", session: URLSession? = nil) -> APIClient {
        APIClient(
            config: ServerConfig(baseURL: URL(string: base)!, token: token, deviceId: "dev1", deviceName: "Test"),
            session: session ?? makeMockSession()
        )
    }

    // MARK: - 1. AppStore unpair cleanup & stale async response rejection

    @MainActor
    func testAppStoreUnpairClearsAllServerScopedStateAndOutbox() async throws {
        let tempDir = FileManager.default.temporaryDirectory.appendingPathComponent("ax-perf-safety-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tempDir) }

        let session = makeMockSession()
        MockProtocol.setHandler { req in
            let resp = HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
            return (resp, Data(#"{"ok":true}"#.utf8))
        }

        let cfg = ServerConfig(baseURL: URL(string: "https://server-a.local")!, token: "tok-a", deviceId: "d1", deviceName: "Mac")
        let cache = EventCache(directory: tempDir)
        let fileCache = FileCache(rootURL: tempDir.appendingPathComponent("files", isDirectory: true))
        let store = AppStore(cache: cache, fileCache: fileCache, loadCredentials: { cfg }, clearCredentials: {})
        store.seedDebugState(client: makeClient(base: "https://server-a.local", token: "tok-a", session: session))

        let decoder = AXJSON.decoder
        let msg = try decoder.decode(AppEvent.self, from: Data(#"{"seq":10,"at":"2026-12-16T00:00:00Z","type":"message","channel":"eng","text":"hello"}"#.utf8))
        let card = try decoder.decode(AppEvent.self, from: Data(#"{"seq":11,"at":"2026-12-16T00:00:01Z","type":"card","channel":"eng","cardId":"c1","summary":"승인"}"#.utf8))
        let closed = try decoder.decode(AppEvent.self, from: Data(#"{"seq":12,"at":"2026-12-16T00:00:02Z","type":"card_closed","channel":"eng","cardId":"c1","state":"approved"}"#.utf8))
        let react = try decoder.decode(AppEvent.self, from: Data(#"{"seq":13,"at":"2026-12-16T00:00:03Z","type":"reaction","target":10,"emoji":"👍"}"#.utf8))
        let read = try decoder.decode(AppEvent.self, from: Data(#"{"seq":14,"at":"2026-12-16T00:00:04Z","type":"read","channel":"eng","upTo":10}"#.utf8))
        for e in [msg, card, closed, react, read] { store.ingest(e, live: false) }

        store.pending = [PendingMessage(id: "p1", channel: "eng", text: "queued", at: .now, failed: false)]
        store.startReply(to: msg, name: "라떼", in: "eng")
        store.lastError = "이전 오류"
        let oldPendingKey = store.pendingKey
        XCTAssertNotNil(UserDefaults.standard.data(forKey: oldPendingKey))

        await store.unpair()

        XCTAssertNil(store.config)
        XCTAssertNil(store.client)
        XCTAssertEqual(store.connection, .unpaired)
        XCTAssertTrue(store.timelines.isEmpty)
        XCTAssertTrue(store.openCards.isEmpty)
        XCTAssertTrue(store.closedCards.isEmpty)
        XCTAssertTrue(store.reactions.isEmpty)
        XCTAssertTrue(store.readSeq.isEmpty)
        XCTAssertNil(store.bots)
        XCTAssertNil(store.status)
        XCTAssertTrue(store.pending.isEmpty)
        XCTAssertTrue(store.replyDraft.isEmpty)
        XCTAssertNil(store.lastError)
        XCTAssertNil(store.toast)
        XCTAssertEqual(store.lastSeq, 0)
        XCTAssertEqual(store.oldestLoadedSeq, 0)
        XCTAssertNil(UserDefaults.standard.data(forKey: oldPendingKey))
    }

    @MainActor
    func testAppStoreRejectsStaleRefreshAndApprovalsAfterStop() async throws {
        let gate = DispatchSemaphore(value: 0)
        let entered = expectation(description: "channels request entered")
        let session = makeMockSession()

        MockProtocol.setHandler { req in
            let url = req.url!
            if url.path.contains("views/channels") {
                entered.fulfill()
                _ = gate.wait(timeout: .now() + 2)
                let body = #"{"data":{"channels":[{"id":"stale-room","label":"이전 서버 방","group":"Core"}]}}"#
                let resp = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
                return (resp, Data(body.utf8))
            }
            let resp = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
            return (resp, Data(#"{"data":{"cards":[]}}"#.utf8))
        }

        let tempDir = FileManager.default.temporaryDirectory.appendingPathComponent("ax-stale-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tempDir) }
        let store = AppStore(cache: EventCache(directory: tempDir), fileCache: FileCache(rootURL: tempDir.appendingPathComponent("f")), loadCredentials: { nil }, clearCredentials: {})
        store.seedDebugState(client: makeClient(base: "https://server-a.local", token: "tok-a", session: session))

        let task = Task { await store.refreshRooms() }
        await fulfillment(of: [entered], timeout: 2)

        // Stop (as happens on unpair / server switch) while refreshRooms is in flight.
        store.stop()
        gate.signal()
        await task.value

        XCTAssertTrue(store.channels.isEmpty, "Stale refreshRooms response must not repopulate channels after stop()")
    }

    // MARK: - 2. DevStore disconnect cancels streams & rejects stale diff/PR/fanout loads

    @MainActor
    func testDevStoreDisconnectCancelsStreamsClearsStateAndRejectsStaleLoads() async throws {
        let diffEntered = expectation(description: "diff request entered")
        let diffGate = DispatchSemaphore(value: 0)
        let session = makeMockSession()

        MockProtocol.setHandler { req in
            let url = req.url!
            let comps = URLComponents(url: url, resolvingAgainstBaseURL: false)
            if comps?.queryItems?.contains(where: { $0.name == "diff" }) == true {
                diffEntered.fulfill()
                _ = diffGate.wait(timeout: .now() + 2)
                let body = #"{"data":{"sessionId":"s1","files":[{"path":"a.swift","additions":1,"deletions":0}]}}"#
                let resp = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
                return (resp, Data(body.utf8))
            }
            if url.path.contains("dev/stream") {
                Thread.sleep(forTimeInterval: 0.2)
                let resp = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": "text/event-stream"])!
                return (resp, Data())
            }
            let body = #"{"data":{"hosts":[],"models":[],"repos":[],"sessions":[{"id":"s1","host":"h1","title":"Old Server Session","repoPath":"/tmp/r","model":"claude:opus","source":"cli","status":"idle","turnCount":1,"lastLine":"ok","updatedAt":"2026-12-16T00:00:00Z"}]}}"#
            let resp = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
            return (resp, Data(body.utf8))
        }

        let client = makeClient(base: "https://server-a.local", token: "tok-a", session: session)
        let dev = DevStore(client: { client }, cacheURL: nil)
        XCTAssertTrue(dev.resetUsageChipsStateIfTokenChanged("tok-a"))

        await dev.reload()
        XCTAssertEqual(dev.sessions.count, 1)
        XCTAssertTrue(dev.isListStreamRunning)
        XCTAssertTrue(dev.isUsageRefreshRunning)

        dev.follow("s1")
        XCTAssertEqual(dev.followedSessionIds, ["s1"])

        let diffTask = Task { await dev.loadDiff("s1") }
        await fulfillment(of: [diffEntered], timeout: 2)

        // Switching to a new token (or unpairing with nil) must cancel all streams & clear server state.
        XCTAssertFalse(dev.resetUsageChipsStateIfTokenChanged(nil))
        XCTAssertFalse(dev.isListStreamRunning)
        XCTAssertFalse(dev.isUsageRefreshRunning)
        XCTAssertTrue(dev.followedSessionIds.isEmpty)
        XCTAssertTrue(dev.sessions.isEmpty)
        XCTAssertTrue(dev.details.isEmpty)

        // Release the stale in-flight diff load and confirm it does not repopulate diffs.
        diffGate.signal()
        await diffTask.value
        XCTAssertNil(dev.diffs["s1"], "Stale loadDiff response must not repopulate diffs after disconnect()")
    }

    // MARK: - 3. Non-finite Double -> Int safety in UsageTelemetry

    func testUsageTelemetryHandlesNonFiniteAndExtremeValuesWithoutTrapping() {
        for bad in [Double.nan, .infinity, -.infinity] {
            XCTAssertEqual(UsageFormat.compactTokens(bad), "0")
            XCTAssertEqual(UsageFormat.krw(bad), "₩0")
        }
        // Extreme finite values must not overflow Int conversion.
        XCTAssertTrue(UsageFormat.krw(Double.greatestFiniteMagnitude).hasPrefix("₩"))
        XCTAssertTrue(UsageFormat.krw(-Double.greatestFiniteMagnitude).hasPrefix("-₩"))

        // Non-finite remaining/usedPercent in UsageAccountWindow must stay finite in 0...100.
        let winNaN = UsageAccountWindow(window: "five_hour", utilization: .nan, usedPercent: .nan, remainingPercent: .nan)
        XCTAssertEqual(winNaN.remaining, 100)
        let winInf = UsageAccountWindow(window: "five_hour", utilization: .infinity, usedPercent: .infinity, remainingPercent: .infinity)
        XCTAssertEqual(winInf.remaining, 100)

        // UsageStatusBarSnapshot.build with non-finite live reading must not trap.
        let reading = DevLiveRateLimitReading(
            vendor: .claude,
            account: "claude-main",
            status: "allowed",
            fiveHour: DevRateLimitWindowReading(utilization: .nan, resetsAt: nil),
            sevenDay: DevRateLimitWindowReading(utilization: .infinity, resetsAt: nil),
            at: .now
        )
        let snap = UsageStatusBarSnapshot.build(report: nil, liveReadings: [reading.key: reading], now: .now)
        XCTAssertEqual(snap.items.count, 1)
        XCTAssertGreaterThanOrEqual(snap.items[0].usedPercent, 0)
        XCTAssertLessThanOrEqual(snap.items[0].usedPercent, 100)
    }

    // MARK: - 4. Cross-server switch with same session ID ("s1") preserves Server B diff/PRs/detail

    @MainActor
    func testDevStoreServerSwitchSameSessionIdPreservesServerBStateAgainstLateServerAResponse() async throws {
        let serverADiffEntered = expectation(description: "server A diff entered")
        let serverAPREntered = expectation(description: "server A PR entered")
        let serverAOpenEntered = expectation(description: "server A open entered")
        let serverAGate = DispatchSemaphore(value: 0)
        let session = makeMockSession()

        MockProtocol.setHandler { req in
            let url = req.url!
            let isServerA = url.host == "server-a.local"
            let comps = URLComponents(url: url, resolvingAgainstBaseURL: false)
            let queryItems = comps?.queryItems ?? []

            if url.path.contains("views/devprs") {
                if isServerA {
                    serverAPREntered.fulfill()
                    _ = serverAGate.wait(timeout: .now() + 2)
                    let body = #"{"data":{"prs":[{"number":101,"title":"Server A PR","state":"OPEN","url":"https://example.com/pr/101","repo":"repo-a"}]}}"#
                    let resp = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
                    return (resp, Data(body.utf8))
                } else {
                    let body = #"{"data":{"prs":[{"number":202,"title":"Server B PR","state":"OPEN","url":"https://example.com/pr/202","repo":"repo-b"}]}}"#
                    let resp = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
                    return (resp, Data(body.utf8))
                }
            }

            if queryItems.contains(where: { $0.name == "diff" }) {
                if isServerA {
                    serverADiffEntered.fulfill()
                    _ = serverAGate.wait(timeout: .now() + 2)
                    let body = #"{"data":{"sessionId":"s1","files":[{"path":"server-a.swift","additions":1,"deletions":0}]}}"#
                    let resp = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
                    return (resp, Data(body.utf8))
                } else {
                    let body = #"{"data":{"sessionId":"s1","files":[{"path":"server-b.swift","additions":9,"deletions":2}]}}"#
                    let resp = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
                    return (resp, Data(body.utf8))
                }
            }

            if queryItems.contains(where: { $0.name == "session" && $0.value == "s1" }) {
                if isServerA {
                    serverAOpenEntered.fulfill()
                    _ = serverAGate.wait(timeout: .now() + 2)
                    let body = #"{"data":{"session":{"id":"s1","host":"hA","title":"Server A Detail","repoPath":"/tmp/a","model":"claude:opus","source":"cli","status":"idle","turnCount":1,"lastLine":"from A","updatedAt":"2026-12-16T00:00:00Z","turns":[]}}}"#
                    let resp = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
                    return (resp, Data(body.utf8))
                } else {
                    let body = #"{"data":{"session":{"id":"s1","host":"hB","title":"Server B Detail","repoPath":"/tmp/b","model":"claude:opus","source":"cli","status":"idle","turnCount":2,"lastLine":"from B","updatedAt":"2026-12-16T00:01:00Z","turns":[]}}}"#
                    let resp = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
                    return (resp, Data(body.utf8))
                }
            }

            if url.path.contains("dev/stream") {
                Thread.sleep(forTimeInterval: 0.2)
                let resp = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": "text/event-stream"])!
                return (resp, Data())
            }

            let resp = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
            return (resp, Data(#"{"data":{}}"#.utf8))
        }

        let clientA = makeClient(base: "https://server-a.local", token: "tok-a", session: session)
        let clientB = makeClient(base: "https://server-b.local", token: "tok-b", session: session)
        nonisolated(unsafe) var activeClient = clientA
        let dev = DevStore(client: { activeClient }, cacheURL: nil)
        defer { dev.disconnect() }

        XCTAssertTrue(dev.resetUsageChipsStateIfTokenChanged("tok-a"))

        // 1) Fire in-flight diff, PR list, and open() on Server A for session "s1".
        let staleDiffTask = Task { await dev.loadDiff("s1") }
        let stalePRTask = Task { await dev.loadPRs(session: "s1") }
        let staleOpenTask = Task { await dev.open("s1") }
        await fulfillment(of: [serverADiffEntered, serverAPREntered, serverAOpenEntered], timeout: 2)

        // 2) Switch to Server B (triggers disconnect() internally) and load the SAME session ID "s1".
        activeClient = clientB
        XCTAssertTrue(dev.resetUsageChipsStateIfTokenChanged("tok-b"))
        await dev.loadDiff("s1")
        await dev.loadPRs(session: "s1")
        await dev.open("s1")

        XCTAssertEqual(dev.diffs["s1"]?.files?.first?.path, "server-b.swift")
        XCTAssertEqual(dev.prs["s1"]?.first?.number, 202)
        XCTAssertEqual(dev.details["s1"]?.title, "Server B Detail")

        // 3) Release all three late Server A responses and verify Server B state is untouched.
        serverAGate.signal()
        serverAGate.signal()
        serverAGate.signal()
        await staleDiffTask.value
        await stalePRTask.value
        await staleOpenTask.value

        XCTAssertEqual(dev.diffs["s1"]?.files?.first?.path, "server-b.swift", "Late Server A diff must not overwrite Server B diff")
        XCTAssertEqual(dev.prs["s1"]?.first?.number, 202, "Late Server A PR list must not overwrite Server B PRs")
        XCTAssertEqual(dev.details["s1"]?.title, "Server B Detail", "Late Server A open() must not overwrite Server B detail")
    }

    // MARK: - 5. AppStore unpair clears FileCache before allowing reconnect / remote unpair

    @MainActor
    func testAppStoreUnpairPurgesFileCacheBeforeRemoteUnpairSoNewConnectionDownloadsSurvive() async throws {
        let tempDir = FileManager.default.temporaryDirectory.appendingPathComponent("ax-unpair-order-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tempDir) }

        let unpairEntered = expectation(description: "remote unpair entered")
        let unpairGate = DispatchSemaphore(value: 0)
        let session = makeMockSession()

        MockProtocol.setHandler { req in
            let url = req.url!
            if url.path.contains("unpair") {
                unpairEntered.fulfill()
                _ = unpairGate.wait(timeout: .now() + 2)
            }
            let resp = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
            return (resp, Data(#"{"ok":true}"#.utf8))
        }

        let fileCache = FileCache(rootURL: tempDir.appendingPathComponent("files", isDirectory: true))
        let oldCached = try await fileCache.store(data: Data("old-server-file".utf8), forKey: "old-key", fileName: "old.txt")
        XCTAssertTrue(FileManager.default.fileExists(atPath: oldCached.path))

        let cfgA = ServerConfig(baseURL: URL(string: "https://server-a.local")!, token: "tok-a", deviceId: "d1", deviceName: "Mac")
        let store = AppStore(cache: EventCache(directory: tempDir), fileCache: fileCache, loadCredentials: { cfgA }, clearCredentials: {})
        store.seedDebugState(client: makeClient(base: "https://server-a.local", token: "tok-a", session: session))

        let unpairTask = Task { await store.unpair() }
        await fulfillment(of: [unpairEntered], timeout: 2)

        // By the time remote POST unpair is sent, local fileCache must already be cleared and config must be nil.
        XCTAssertNil(store.config)
        XCTAssertFalse(FileManager.default.fileExists(atPath: oldCached.path), "Old server cache must be purged before remote unpair")

        // Simulate user immediately re-pairing with Server B and caching a new file while old remote unpair is still in flight.
        let newCached = try await fileCache.store(data: Data("new-server-file".utf8), forKey: "new-key", fileName: "new.txt")
        XCTAssertTrue(FileManager.default.fileExists(atPath: newCached.path))

        // Finish the old remote unpair and verify Server B's cached file is still intact!
        unpairGate.signal()
        await unpairTask.value
        XCTAssertTrue(FileManager.default.fileExists(atPath: newCached.path), "Old unpair completion must not wipe new connection's downloads")
    }
}
