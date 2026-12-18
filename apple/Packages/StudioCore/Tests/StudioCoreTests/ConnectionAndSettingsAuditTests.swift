import Foundation
import XCTest
@testable import StudioCore

final class ConnectionAndSettingsAuditTests: XCTestCase {
    private final class MockProtocol: URLProtocol, @unchecked Sendable {
        private static let lock = NSLock()
        nonisolated(unsafe) private static var _handler: (@Sendable (URLRequest, URLProtocol) -> Void)?

        static func setHandler(_ handler: (@Sendable (URLRequest, URLProtocol) -> Void)?) {
            lock.withLock { _handler = handler }
        }

        private static func currentHandler() -> (@Sendable (URLRequest, URLProtocol) -> Void)? {
            lock.withLock { _handler }
        }

        override class func canInit(with request: URLRequest) -> Bool { true }
        override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

        override func startLoading() {
            guard let h = Self.currentHandler() else {
                client?.urlProtocol(self, didFailWithError: URLError(.badServerResponse))
                return
            }
            h(request, self)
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

    // MARK: - SSE Content-Type & Keepalive Watchdog

    func testSSERejectsNonEventStream200Response() async {
        let session = makeMockSession()
        MockProtocol.setHandler { req, proto in
            let resp = HTTPURLResponse(
                url: req.url!,
                statusCode: 200,
                httpVersion: nil,
                headerFields: ["Content-Type": "text/html; charset=utf-8"]
            )!
            proto.client?.urlProtocol(proto, didReceive: resp, cacheStoragePolicy: .notAllowed)
            proto.client?.urlProtocol(proto, didLoad: Data("<html>login</html>".utf8))
            proto.client?.urlProtocolDidFinishLoading(proto)
        }

        let req = URLRequest(url: URL(string: "https://ax.local/m/v1/app/stream")!)
        do {
            for try await _ in SSE.stream(req, session: session, announceOpen: true) {}
            XCTFail("Expected invalid_content_type error")
        } catch let err as APIError {
            if case .server(let status, let code, _) = err {
                XCTAssertEqual(status, 200)
                XCTAssertEqual(code, "invalid_content_type")
            } else {
                XCTFail("Expected .server(200, invalid_content_type), got \(err)")
            }
        } catch {
            XCTFail("Unexpected error: \(error)")
        }
    }

    func testSSEKeepaliveWatchdogTimesOutIdleStream() async {
        let session = makeMockSession()
        MockProtocol.setHandler { req, proto in
            let resp = HTTPURLResponse(
                url: req.url!,
                statusCode: 200,
                httpVersion: nil,
                headerFields: ["Content-Type": "text/event-stream"]
            )!
            proto.client?.urlProtocol(proto, didReceive: resp, cacheStoragePolicy: .notAllowed)
            proto.client?.urlProtocol(proto, didLoad: Data(": open\n\n".utf8))
            // Intentionally keep stream silent to trigger keepalive watchdog.
        }

        let req = URLRequest(url: URL(string: "https://ax.local/m/v1/app/stream")!)
        var sawOpen = false
        do {
            for try await m in SSE.stream(req, session: session, announceOpen: true, keepaliveTimeout: .milliseconds(120)) {
                if m.event == SSE.openEvent { sawOpen = true }
            }
            XCTFail("Expected watchdog timeout")
        } catch let err as APIError {
            XCTAssertTrue(sawOpen)
            XCTAssertEqual(err, .offline)
        } catch {
            XCTFail("Expected APIError.offline, got \(error)")
        }
    }

    func testSSEKeepaliveCommentsResetWatchdog() async throws {
        let session = makeMockSession()
        MockProtocol.setHandler { req, proto in
            let resp = HTTPURLResponse(
                url: req.url!,
                statusCode: 200,
                httpVersion: nil,
                headerFields: ["Content-Type": "text/event-stream"]
            )!
            proto.client?.urlProtocol(proto, didReceive: resp, cacheStoragePolicy: .notAllowed)
            proto.client?.urlProtocol(proto, didLoad: Data(": open\n\n".utf8))
            DispatchQueue.global().asyncAfter(deadline: .now() + 0.25) {
                proto.client?.urlProtocol(proto, didLoad: Data(": keepalive\n\n".utf8))
            }
            DispatchQueue.global().asyncAfter(deadline: .now() + 0.50) {
                proto.client?.urlProtocol(proto, didLoad: Data(": keepalive\n\n".utf8))
            }
            DispatchQueue.global().asyncAfter(deadline: .now() + 0.75) {
                proto.client?.urlProtocol(proto, didLoad: Data("event: ping\ndata: ok\n\n".utf8))
                proto.client?.urlProtocolDidFinishLoading(proto)
            }
        }

        let req = URLRequest(url: URL(string: "https://ax.local/m/v1/app/stream")!)
        var events: [String] = []
        for try await m in SSE.stream(req, session: session, announceOpen: true, keepaliveTimeout: .milliseconds(600)) {
            events.append(m.event)
        }
        XCTAssertEqual(events, [SSE.openEvent, "ping"])
    }

    // MARK: - AppStore Reaction Dedup & Token Switch

    @MainActor
    func testReactionOptimisticEchoDoesNotDuplicate() async throws {
        let session = makeMockSession()
        MockProtocol.setHandler { req, proto in
            let resp = HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
            proto.client?.urlProtocol(proto, didReceive: resp, cacheStoragePolicy: .notAllowed)
            proto.client?.urlProtocol(proto, didLoad: Data(#"{"ok":true}"#.utf8))
            proto.client?.urlProtocolDidFinishLoading(proto)
        }

        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("react-dedup-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }

        let store = AppStore(cache: EventCache(directory: dir), loadCredentials: { nil }, clearCredentials: {})
        let client = APIClient(
            config: ServerConfig(baseURL: URL(string: "https://ax.local")!, token: "t1", deviceId: "d1", deviceName: "Mac"),
            session: session
        )
        store.seedDebugState(client: client)

        store.react(42, emoji: "👍")
        XCTAssertEqual(store.reactions[42], ["👍"])

        // Server echoes the same reaction over SSE.
        let echo = try AXJSON.decoder.decode(
            AppEvent.self,
            from: Data(#"{"type":"reaction","seq":43,"at":"2026-12-18T00:00:00Z","target":42,"emoji":"👍"}"#.utf8)
        )
        store.ingest(echo, live: true)
        XCTAssertEqual(store.reactions[42], ["👍"], "Echoed reaction must not duplicate optimistic emoji")
    }

    // MARK: - DevStore Stops Retrying on Unauthorized

    @MainActor
    func testDevStoreStopsRetryingListStreamOnUnauthorized() async {
        let countLock = NSLock()
        nonisolated(unsafe) var streamHits = 0
        let session = makeMockSession()
        MockProtocol.setHandler { req, proto in
            let url = req.url!
            if url.path.contains("dev/stream") {
                countLock.withLock { streamHits += 1 }
                let resp = HTTPURLResponse(url: url, statusCode: 401, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
                proto.client?.urlProtocol(proto, didReceive: resp, cacheStoragePolicy: .notAllowed)
                proto.client?.urlProtocol(proto, didLoad: Data(#"{"error":"unauthorized"}"#.utf8))
                proto.client?.urlProtocolDidFinishLoading(proto)
                return
            }
            let resp = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
            proto.client?.urlProtocol(proto, didReceive: resp, cacheStoragePolicy: .notAllowed)
            proto.client?.urlProtocol(proto, didLoad: Data(#"{"data":{"hosts":[],"models":[],"repos":[],"sessions":[]}}"#.utf8))
            proto.client?.urlProtocolDidFinishLoading(proto)
        }

        let api = APIClient(
            config: ServerConfig(baseURL: URL(string: "https://ax.local")!, token: "expired", deviceId: "d1", deviceName: "Mac"),
            session: session
        )
        let dev = DevStore(client: { api }, cacheURL: nil)
        dev.listRetryDelay = .milliseconds(20)
        await dev.reload()
        try? await Task.sleep(for: .milliseconds(160))

        let hits = countLock.withLock { streamHits }
        XCTAssertEqual(hits, 1, "List stream must stop retrying on 401 unauthorized")
        XCTAssertFalse(dev.isListStreamRunning)
        dev.disconnect()
    }

    // MARK: - AppSettingsPayload & NotificationPreferences

    func testAppSettingsPayloadDecodesDaemonEnvelope() throws {
        let json = """
        {
          "ok": true,
          "data": {
            "settings": {
              "connectionMode": "tailscale",
              "relayUrl": "https://relay.example.com",
              "tailscaleUrl": "https://mac.tail1234.ts.net",
              "defaultAutoOrchestrate": true,
              "defaultWorktree": false,
              "workspaceRoot": "~/dev",
              "notifyChat": true,
              "notifyApprovals": false,
              "notifySessionDone": true
            },
            "connection": {
              "mode": "tailscale",
              "relay": {
                "configured": true,
                "connected": true,
                "url": "https://m1.relay.example.com",
                "machineId": "m1"
              },
              "tailscale": {
                "installed": true,
                "running": true,
                "dnsName": "mac.tail1234.ts.net",
                "ip": "100.80.1.2",
                "suggestedHttpsUrl": "https://mac.tail1234.ts.net",
                "suggestedHttpUrl": "http://100.80.1.2:47620",
                "note": "tailscale serve --bg http://127.0.0.1:47620"
              },
              "localUrl": "http://192.168.1.10:47620"
            }
          }
        }
        """
        let env = try AXJSON.decoder.decode(ViewEnvelope<AppSettingsPayload>.self, from: Data(json.utf8))
        let p = env.data
        XCTAssertEqual(p.connectionMode, .tailscale)
        XCTAssertEqual(p.relayUrl, "https://relay.example.com")
        XCTAssertTrue(p.relayConnected)
        XCTAssertEqual(p.relayPublicUrl, "https://m1.relay.example.com")
        XCTAssertEqual(p.tailscaleUrl, "https://mac.tail1234.ts.net")
        XCTAssertTrue(p.tailscale.installed)
        XCTAssertTrue(p.tailscale.running)
        XCTAssertEqual(p.tailscale.dnsName, "mac.tail1234.ts.net")
        XCTAssertEqual(p.tailscale.ip, "100.80.1.2")
        XCTAssertEqual(p.tailscale.bestSuggestedURL, "https://mac.tail1234.ts.net")
        XCTAssertEqual(p.localUrl, "http://192.168.1.10:47620")
        XCTAssertTrue(p.defaultAutoOrchestrate)
        XCTAssertFalse(p.defaultWorktree)
        XCTAssertEqual(p.workspaceRoot, "~/dev")
        XCTAssertTrue(p.notifications.chat)
        XCTAssertFalse(p.notifications.cards)
        XCTAssertTrue(p.notifications.sessionDone)
    }

    func testNotificationPreferencesRespectToggles() throws {
        let suiteName = "ax.notify.test.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let msg = try AXJSON.decoder.decode(AppEvent.self, from: Data(#"{"type":"message","seq":1,"at":"2026-12-18T00:00:00Z","role":"assistant","text":"안녕"}"#.utf8))
        let card = try AXJSON.decoder.decode(AppEvent.self, from: Data(#"{"type":"card","seq":2,"at":"2026-12-18T00:00:00Z","cardId":"c1","summary":"승인"}"#.utf8))
        let done = try AXJSON.decoder.decode(AppEvent.self, from: Data(#"{"type":"delegation","seq":3,"at":"2026-12-18T00:00:00Z","state":"done","task":"build"}"#.utf8))

        // Defaults are all ON
        XCTAssertTrue(NotificationPreferences.shouldNotify(event: msg, defaults: defaults))
        XCTAssertTrue(NotificationPreferences.shouldNotify(event: card, defaults: defaults))
        XCTAssertTrue(NotificationPreferences.shouldNotify(event: done, defaults: defaults))

        // Disabling each toggle suppresses only that category
        defaults.set(false, forKey: NotificationPreferences.chatKey)
        XCTAssertFalse(NotificationPreferences.shouldNotify(event: msg, defaults: defaults))
        XCTAssertTrue(NotificationPreferences.shouldNotify(event: card, defaults: defaults))

        defaults.set(false, forKey: NotificationPreferences.cardsKey)
        XCTAssertFalse(NotificationPreferences.shouldNotify(event: card, defaults: defaults))
        XCTAssertTrue(NotificationPreferences.shouldNotify(event: done, defaults: defaults))

        defaults.set(false, forKey: NotificationPreferences.sessionDoneKey)
        XCTAssertFalse(NotificationPreferences.shouldNotify(event: done, defaults: defaults))
        XCTAssertFalse(NotificationPreferences.shouldNotifySessionDone(defaults: defaults))
    }

    func testPairLinkClassifiesTailscaleVsRelay() {
        XCTAssertEqual(PairLink.classifyURL(URL(string: "https://my-mac.tail1234.ts.net")!), .tailscale)
        XCTAssertEqual(PairLink.classifyURL(URL(string: "http://100.88.12.5:47620")!), .tailscale)
        XCTAssertEqual(PairLink.classifyURL(URL(string: "https://m1.relay.example.com")!), .relay)
    }
}
