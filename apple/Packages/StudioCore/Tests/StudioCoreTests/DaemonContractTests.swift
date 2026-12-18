import Foundation
import XCTest
@testable import StudioCore

final class DaemonContractTests: XCTestCase {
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
            do {
                let (resp, data) = try h(request)
                client?.urlProtocol(self, didReceive: resp, cacheStoragePolicy: .notAllowed)
                if !data.isEmpty {
                    client?.urlProtocol(self, didLoad: data)
                }
                client?.urlProtocolDidFinishLoading(self)
            } catch {
                client?.urlProtocol(self, didFailWithError: error)
            }
        }

        override func stopLoading() {}
    }

    override func tearDown() {
        MockProtocol.setHandler(nil)
        super.tearDown()
    }

    private func makeClient(base: String) -> APIClient {
        let cfg = URLSessionConfiguration.ephemeral
        cfg.protocolClasses = [MockProtocol.self]
        let session = URLSession(configuration: cfg)
        return APIClient(
            config: ServerConfig(baseURL: URL(string: base)!, token: "secret-bearer-token", deviceId: "dev-1", deviceName: "Test Device"),
            session: session
        )
    }

    // MARK: - ViewEnvelope wrapped + flat wire contracts

    func testViewsDevStudioWrappedAndFlatContracts() throws {
        let payload = """
        {
          "hosts": [{ "id": "mac-mini", "label": "Mac mini", "online": true, "latencyMs": 0 }],
          "models": [{ "id": "claude:opus", "label": "Claude Opus", "vendor": "claude" }],
          "repos": [],
          "sessions": [{
            "id": "mac-mini/claude:sess-1",
            "host": "mac-mini",
            "source": "claude-code",
            "title": "Fix API contract",
            "repoName": "ax-devstudio",
            "repoPath": "/Users/dev/ax-devstudio",
            "model": "claude:opus",
            "status": "running",
            "updatedAt": "2026-12-17T07:00:00.000Z",
            "turnCount": 4,
            "lastLine": "Running tests"
          }],
          "total": 1
        }
        """

        let wrapped = #"{"ok":true,"data":\#(payload)}"#
        let decodedWrapped = try AXJSON.decoder.decode(ViewEnvelope<DevStudioList>.self, from: Data(wrapped.utf8))
        XCTAssertEqual(decodedWrapped.data.hosts.first?.id, "mac-mini")
        XCTAssertEqual(decodedWrapped.data.sessions.count, 1)
        XCTAssertEqual(decodedWrapped.data.sessions.first?.id, "mac-mini/claude:sess-1")
        XCTAssertEqual(decodedWrapped.data.models.first?.vendor, .claude)

        // Flat daemon response fallback (no `"data"` wrapper)
        let flat = payload.replacingOccurrences(of: "{", with: #"{"ok":true,"#, options: [], range: payload.startIndex..<payload.index(after: payload.startIndex))
        let decodedFlat = try AXJSON.decoder.decode(ViewEnvelope<DevStudioList>.self, from: Data(flat.utf8))
        XCTAssertEqual(decodedFlat.data.sessions.first?.title, "Fix API contract")
        XCTAssertEqual(decodedFlat.data.total, 1)
    }

    func testViewsDevOrgWrappedAndFlatContracts() throws {
        let wrappedWithOrg = """
        {
          "ok": true,
          "data": {
            "org": {
              "folders": [{ "id": "f_1", "name": "Core" }],
              "names": { "f_1": "Core Platform" },
              "assign": { "mac/claude:1": "f_1" },
              "pinned": ["mac/claude:1"],
              "archived": ["mac/codex:old"]
            }
          }
        }
        """
        let env1 = try AXJSON.decoder.decode(ViewEnvelope<DevOrgEnvelope>.self, from: Data(wrappedWithOrg.utf8))
        XCTAssertEqual(env1.data.org.folders.first?.name, "Core")
        XCTAssertEqual(env1.data.org.pinned, ["mac/claude:1"])
        XCTAssertEqual(env1.data.org.archived, ["mac/codex:old"])

        let wrappedFlatOrg = """
        {
          "ok": true,
          "data": {
            "folders": [{ "id": "f_2", "name": "Apps" }],
            "names": {},
            "assign": {},
            "pinned": [],
            "archived": []
          }
        }
        """
        let env2 = try AXJSON.decoder.decode(ViewEnvelope<DevOrgEnvelope>.self, from: Data(wrappedFlatOrg.utf8))
        XCTAssertEqual(env2.data.org.folders.first?.id, "f_2")

        let flatNoData = """
        {
          "ok": true,
          "folders": [{ "id": "f_3", "name": "Tools" }],
          "names": {},
          "assign": {},
          "pinned": ["s1"],
          "archived": []
        }
        """
        let env3 = try AXJSON.decoder.decode(ViewEnvelope<DevOrgEnvelope>.self, from: Data(flatNoData.utf8))
        XCTAssertEqual(env3.data.org.folders.first?.name, "Tools")
        XCTAssertEqual(env3.data.org.pinned, ["s1"])
    }

    func testViewsDevicesWrappedAndFlatContracts() throws {
        let wrapped = """
        {
          "ok": true,
          "data": {
            "devices": [
              {
                "id": "dev-iphone-1",
                "name": "Developer iPhone",
                "platform": "ios",
                "appVersion": "1.0(10)",
                "lastSeenAt": "2026-12-17T06:55:00.000Z",
                "current": false
              }
            ]
          }
        }
        """
        let v1 = try AXJSON.decoder.decode(ViewEnvelope<DevicesView>.self, from: Data(wrapped.utf8))
        XCTAssertEqual(v1.data.devices.count, 1)
        XCTAssertEqual(v1.data.devices[0].id, "dev-iphone-1")
        XCTAssertEqual(v1.data.devices[0].platform, "ios")

        let flat = """
        {
          "ok": true,
          "devices": [
            { "id": "local", "name": "Local Mac", "platform": "macos", "current": true }
          ]
        }
        """
        let v2 = try AXJSON.decoder.decode(ViewEnvelope<DevicesView>.self, from: Data(flat.utf8))
        XCTAssertEqual(v2.data.devices.first?.current, true)
    }

    func testViewsUsageWrappedAndFlatContracts() throws {
        let wrapped = """
        {
          "ok": true,
          "data": {
            "period": "7d",
            "totals": {
              "calls": 42,
              "failures": 1,
              "costUsd": 4.25,
              "costKrw": 5900,
              "inputTokens": 120000,
              "outputTokens": 30000
            },
            "byModel": [
              { "model": "claude-opus-5-5", "providerId": "anthropic", "calls": 20, "costUsd": 3.0 }
            ],
            "byAccount": [
              {
                "account": "claude-max",
                "vendor": "claude",
                "label": "Claude",
                "calls": 20,
                "failures": 0,
                "inputTokens": 100000,
                "outputTokens": 20000,
                "cacheReadTokens": 0,
                "cacheWriteTokens": 0,
                "totalTokens": 120000,
                "costUsd": 3.0,
                "costKrw": 4200,
                "estKrw": 4200
              }
            ]
          }
        }
        """
        let u1 = try AXJSON.decoder.decode(ViewEnvelope<UsageView>.self, from: Data(wrapped.utf8))
        XCTAssertEqual(u1.data.period, "7d")
        XCTAssertEqual(u1.data.totals?.calls, 42)
        XCTAssertEqual(u1.data.byModel?.first?.model, "claude-opus-5-5")

        let jv = try AXJSON.decoder.decode(ViewEnvelope<JSONValue>.self, from: Data(wrapped.utf8))
        let report = UsageReport(jv.data)
        XCTAssertEqual(report.byAccount.first?.resolvedVendor, .claude)

        let flat = """
        {
          "ok": true,
          "period": "day",
          "totals": { "calls": 5, "failures": 0, "costUsd": 0.5 }
        }
        """
        let u2 = try AXJSON.decoder.decode(ViewEnvelope<UsageView>.self, from: Data(flat.utf8))
        XCTAssertEqual(u2.data.period, "day")
        XCTAssertEqual(u2.data.totals?.calls, 5)
    }

    func testViewsApprovalsWrappedAndFlatContracts() throws {
        let wrapped = """
        {
          "ok": true,
          "data": {
            "cards": [
              {
                "type": "card",
                "seq": 101,
                "at": "2026-12-17T07:01:00.000Z",
                "cardId": "card-merge-42",
                "summary": "Merge PR #42 into main",
                "effects": ["merge"],
                "effectLabels": ["PR 병합"],
                "expiresAt": "2026-12-17T08:01:00.000Z",
                "options": [
                  { "id": "merge", "label": "병합", "tone": "primary" },
                  { "id": "hold", "label": "보류", "tone": "neutral" }
                ]
              }
            ]
          }
        }
        """
        let a1 = try AXJSON.decoder.decode(ViewEnvelope<ApprovalsView>.self, from: Data(wrapped.utf8))
        XCTAssertEqual(a1.data.cards.count, 1)
        XCTAssertEqual(a1.data.cards[0].cardId, "card-merge-42")
        XCTAssertEqual(a1.data.cards[0].options?.first?.isPrimary, true)

        let flat = """
        {
          "ok": true,
          "cards": [
            {
              "type": "card",
              "seq": 102,
              "at": "2026-12-17T07:02:00.000Z",
              "cardId": "card-perm-9",
              "summary": "Run test suite"
            }
          ]
        }
        """
        let a2 = try AXJSON.decoder.decode(ViewEnvelope<ApprovalsView>.self, from: Data(flat.utf8))
        XCTAssertEqual(a2.data.cards.first?.cardId, "card-perm-9")
    }

    func testViewsChannelsWrappedAndFlatContracts() throws {
        let wrapped = """
        {
          "ok": true,
          "data": {
            "channels": [
              { "id": "", "label": "라떼", "writable": true, "lastSeq": 25, "unread": 2 },
              { "id": "builds", "label": "빌드 로그", "group": "개발", "writable": false }
            ]
          }
        }
        """
        let c1 = try AXJSON.decoder.decode(ViewEnvelope<ChannelsView>.self, from: Data(wrapped.utf8))
        XCTAssertEqual(c1.data.channels.count, 2)
        XCTAssertTrue(c1.data.channels[0].isMain)
        XCTAssertEqual(c1.data.channels[0].unread, 2)
        XCTAssertFalse(c1.data.channels[1].canWrite)

        let flat = """
        {
          "ok": true,
          "channels": [{ "id": "", "label": "Latte" }]
        }
        """
        let c2 = try AXJSON.decoder.decode(ViewEnvelope<ChannelsView>.self, from: Data(flat.utf8))
        XCTAssertEqual(c2.data.channels.first?.label, "Latte")
    }

    func testAPIClientViewDecodesBothWrappedAndFlatHTTPResponses() async throws {
        let client = makeClient(base: "https://relay.example.com/r/dev1")

        MockProtocol.setHandler { req in
            let resp = HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
            return (resp, Data(#"{"ok":true,"data":{"channels":[{"id":"","label":"Wrapped"}]}}"#.utf8))
        }
        let wrapped: ChannelsView = try await client.view("channels")
        XCTAssertEqual(wrapped.channels.first?.label, "Wrapped")

        MockProtocol.setHandler { req in
            let resp = HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
            return (resp, Data(#"{"ok":true,"channels":[{"id":"","label":"Flat"}]}"#.utf8))
        }
        let flat: ChannelsView = try await client.view("channels")
        XCTAssertEqual(flat.channels.first?.label, "Flat")
    }

    // MARK: - /m/v1/app/events & /m/v1/app/status contracts

    func testAppEventsContractDecodesHasMoreAndLastSeq() throws {
        let json = """
        {
          "ok": true,
          "events": [
            {
              "type": "message",
              "seq": 10,
              "at": "2026-12-17T07:00:00.000Z",
              "role": "owner",
              "text": "Status check"
            },
            {
              "type": "message",
              "seq": 11,
              "at": "2026-12-17T07:00:05.000Z",
              "role": "assistant",
              "text": "All builds green."
            }
          ],
          "hasMore": true,
          "lastSeq": 42
        }
        """
        let page = try AXJSON.decoder.decode(EventsPage.self, from: Data(json.utf8))
        XCTAssertEqual(page.events.count, 2)
        XCTAssertEqual(page.events.first?.seq, 10)
        XCTAssertEqual(page.events.last?.text, "All builds green.")
        XCTAssertEqual(page.hasMore, true)
        XCTAssertEqual(page.lastSeq, 42)
    }

    func testAppStatusContractDecodesRelayFieldsAndProtocol() throws {
        let json = """
        {
          "ok": true,
          "protocol": 2,
          "serverId": "srv-1234-abcd",
          "lastSeq": 88,
          "serverTime": "2026-12-17T07:10:00.000Z",
          "assistant": { "name": "Latte", "language": "ko", "timezone": "Asia/Seoul" },
          "server": { "version": "0.1.0", "commit": "abc1234", "committedAt": "2026-12-17T01:00:00.000Z" },
          "local": true,
          "stopped": false,
          "publicUrl": "https://mac-studio.relay.example.com",
          "relayUrl": "https://relay.example.com",
          "relayConnected": true
        }
        """
        let status = try AXJSON.decoder.decode(ServerStatus.self, from: Data(json.utf8))
        XCTAssertEqual(status.protocolVersion, 2)
        XCTAssertEqual(status.serverId, "srv-1234-abcd")
        XCTAssertEqual(status.lastSeq, 88)
        XCTAssertEqual(status.local, true)
        XCTAssertEqual(status.stopped, false)
        XCTAssertEqual(status.serverInfo?.version, "0.1.0")
        XCTAssertEqual(status.publicUrl, "https://mac-studio.relay.example.com")
        XCTAssertEqual(status.relayUrl, "https://relay.example.com")
        XCTAssertEqual(status.relayConnected, true)
    }

    // MARK: - Rich Latte MessageEvent contract

    func testRichLatteMessageEventDecodesSectionsStructuredCardNextActionsAndDevSession() throws {
        let json = """
        {
          "type": "message",
          "seq": 55,
          "at": "2026-12-17T07:12:00.000Z",
          "role": "assistant",
          "text": "PR #42 준비 상태를 점검했어요.",
          "devSession": "mac-mini/claude:sess-42",
          "workId": "work-9",
          "sections": [
            { "heading": "테스트 결과", "body": "단위 테스트 48개 모두 통과했어요." },
            { "heading": "변경 범위", "body": "APIClient, Events, RoomView 3개 파일이 수정됐어요." }
          ],
          "structuredCard": {
            "kind": "checklist",
            "title": "릴리즈 체크리스트",
            "items": [
              { "label": "StudioCore swift test", "detail": "48 passed", "done": true },
              { "label": "macOS build", "detail": "Pending verification", "status": "pending" },
              { "label": "iOS Simulator build", "detail": "Queued", "date": "2026-12-17" }
            ]
          },
          "nextActions": ["테스트 다시 실행해줘", "PR #42 병합해줘"]
        }
        """
        let event = try AXJSON.decoder.decode(AppEvent.self, from: Data(json.utf8))
        XCTAssertEqual(event.kind, .message)
        XCTAssertEqual(event.devSession, "mac-mini/claude:sess-42")
        XCTAssertEqual(event.workId, "work-9")
        XCTAssertEqual(event.sections?.count, 2)
        XCTAssertEqual(event.sections?[0], LatteSection(heading: "테스트 결과", body: "단위 테스트 48개 모두 통과했어요."))
        XCTAssertEqual(event.structuredCard?.kind, "checklist")
        XCTAssertEqual(event.structuredCard?.title, "릴리즈 체크리스트")
        XCTAssertEqual(event.structuredCard?.items.count, 3)
        XCTAssertEqual(event.structuredCard?.items[0].isChecked, true)
        XCTAssertEqual(event.structuredCard?.items[1].isChecked, false)
        XCTAssertEqual(event.structuredCard?.items[2].date, "2026-12-17")
        XCTAssertEqual(event.nextActions, ["테스트 다시 실행해줘", "PR #42 병합해줘"])

        // Round-trip Codable check
        let encoded = try JSONEncoder().encode(event)
        let roundTripped = try JSONDecoder().decode(AppEvent.self, from: encoded)
        XCTAssertEqual(roundTripped.sections, event.sections)
        XCTAssertEqual(roundTripped.structuredCard, event.structuredCard)
        XCTAssertEqual(roundTripped.nextActions, event.nextActions)
        XCTAssertEqual(roundTripped.devSession, event.devSession)
    }

    func testStructuredCardTimelineAndComparisonVariants() throws {
        let timelineJSON = """
        {
          "type": "message",
          "seq": 56,
          "at": "2026-12-17T07:13:00.000Z",
          "role": "assistant",
          "text": "",
          "structuredCard": {
            "kind": "timeline",
            "title": "배포 일정",
            "items": [
              { "label": "코드 프리즈", "detail": "PR 병합 마감", "date": "12/17 18:00" }
            ]
          }
        }
        """
        let timelineEvent = try AXJSON.decoder.decode(AppEvent.self, from: Data(timelineJSON.utf8))
        XCTAssertEqual(timelineEvent.structuredCard?.kind, "timeline")
        XCTAssertEqual(timelineEvent.structuredCard?.items.first?.date, "12/17 18:00")
        XCTAssertEqual(timelineEvent.previewLine, "배포 일정")

        let comparisonJSON = """
        {
          "type": "message",
          "seq": 57,
          "at": "2026-12-17T07:14:00.000Z",
          "role": "assistant",
          "text": "모델 비교",
          "structuredCard": {
            "kind": "comparison",
            "title": "응답 속도 비교",
            "items": [
              { "label": "Claude", "value": "1.2s" },
              { "label": "Codex", "detail": "1.5s" }
            ]
          }
        }
        """
        let cmpEvent = try AXJSON.decoder.decode(AppEvent.self, from: Data(comparisonJSON.utf8))
        XCTAssertEqual(cmpEvent.structuredCard?.kind, "comparison")
        XCTAssertEqual(cmpEvent.structuredCard?.items[0].displayDetail, "1.2s")
        XCTAssertEqual(cmpEvent.structuredCard?.items[1].displayDetail, "1.5s")
    }

    // MARK: - APIClient.isOwnURL Path-Prefix Boundary Security Tests (P1-8)

    func testIsOwnURLEnforcesPathPrefixBoundaryOnSharedRelay() throws {
        let aliceClient = makeClient(base: "https://relay.example.com/r/alice")

        // Allowed URLs inside Alice's path prefix
        XCTAssertTrue(aliceClient.isOwnURL(URL(string: "https://relay.example.com/r/alice")!))
        XCTAssertTrue(aliceClient.isOwnURL(URL(string: "https://relay.example.com/r/alice/")!))
        XCTAssertTrue(aliceClient.isOwnURL(URL(string: "https://relay.example.com/r/alice/m/v1/app/files/1")!))
        XCTAssertTrue(aliceClient.isOwnURL(URL(string: "https://relay.example.com:443/r/alice/m/v1/app/files/1")!))
        XCTAssertTrue(aliceClient.isOwnURL(URL(string: "https://relay.example.com/r/alice/sub/../m/v1/app/files/1")!))

        // Blocked URLs: sibling tenant, prefix collision, root, and traversal bypass attempts
        XCTAssertFalse(aliceClient.isOwnURL(URL(string: "https://relay.example.com/r/bob/m/v1/app/files/1")!))
        XCTAssertFalse(aliceClient.isOwnURL(URL(string: "https://relay.example.com/r/alice2/m/v1/app/files/1")!))
        XCTAssertFalse(aliceClient.isOwnURL(URL(string: "https://relay.example.com/r/alice-other/m/v1/app/files/1")!))
        XCTAssertFalse(aliceClient.isOwnURL(URL(string: "https://relay.example.com/")!))
        XCTAssertFalse(aliceClient.isOwnURL(URL(string: "https://relay.example.com/m/v1/app/files/1")!))
        XCTAssertFalse(aliceClient.isOwnURL(URL(string: "https://relay.example.com/r/alice/../bob/m/v1/app/files/1")!))
        XCTAssertFalse(aliceClient.isOwnURL(URL(string: "https://relay.example.com/r/alice/../../r/bob/m/v1/app/files/1")!))
        XCTAssertFalse(aliceClient.isOwnURL(URL(string: "https://relay.example.com/r/alice/%2e%2e/bob/m/v1/app/files/1")!))
        XCTAssertFalse(aliceClient.isOwnURL(URL(string: "https://relay.example.com/r/alice/%2E%2E/bob/m/v1/app/files/1")!))
        XCTAssertFalse(aliceClient.isOwnURL(URL(string: "https://relay.example.com/r/alice%2f..%2fbob/m/v1/app/files/1")!))

        // Blocked URLs: scheme downgrade or port mismatch even under matching prefix
        XCTAssertFalse(aliceClient.isOwnURL(URL(string: "http://relay.example.com/r/alice/m/v1/app/files/1")!))
        XCTAssertFalse(aliceClient.isOwnURL(URL(string: "https://relay.example.com:8443/r/alice/m/v1/app/files/1")!))

        // Bearer token must NEVER attach to another tenant or traversal URL in downloadRequest
        let ownReq = try aliceClient.downloadRequest(for: "https://relay.example.com/r/alice/m/v1/app/files/1")
        XCTAssertEqual(ownReq.value(forHTTPHeaderField: "Authorization"), "Bearer secret-bearer-token")

        let bobReq = try aliceClient.downloadRequest(for: "https://relay.example.com/r/bob/m/v1/app/files/1")
        XCTAssertNil(bobReq.value(forHTTPHeaderField: "Authorization"))

        let traversalReq = try aliceClient.downloadRequest(for: "https://relay.example.com/r/alice/../bob/m/v1/app/files/1")
        XCTAssertNil(traversalReq.value(forHTTPHeaderField: "Authorization"))

        // Trailing slash on baseURL normalizes identically
        let aliceSlashClient = makeClient(base: "https://relay.example.com/r/alice/")
        XCTAssertTrue(aliceSlashClient.isOwnURL(URL(string: "https://relay.example.com/r/alice")!))
        XCTAssertTrue(aliceSlashClient.isOwnURL(URL(string: "https://relay.example.com/r/alice/m/v1/app/status")!))
        XCTAssertFalse(aliceSlashClient.isOwnURL(URL(string: "https://relay.example.com/r/alice2/m/v1/app/status")!))
    }

    // MARK: - Live Cross-Language Golden Fixture Verification (Node daemon -> Swift StudioCore)

    func testGoldenDaemonContractFixtureDecodesEveryEndpoint() throws {
        // Resolve <repo>/packages/daemon/test/fixtures/daemon-contracts.json relative to this test file
        let thisFile = URL(fileURLWithPath: #filePath)
        let repoRoot = thisFile
            .deletingLastPathComponent() // StudioCoreTests
            .deletingLastPathComponent() // Tests
            .deletingLastPathComponent() // StudioCore
            .deletingLastPathComponent() // Packages
            .deletingLastPathComponent() // apple
            .deletingLastPathComponent() // repo root
        let fixtureURL = repoRoot.appendingPathComponent("packages/daemon/test/fixtures/daemon-contracts.json")
        guard FileManager.default.fileExists(atPath: fixtureURL.path) else {
            XCTFail("Missing shared golden contract fixture at \(fixtureURL.path)")
            return
        }

        let rawData = try Data(contentsOf: fixtureURL)
        let root = try XCTUnwrap(JSONSerialization.jsonObject(with: rawData) as? [String: Any])
        func bytes(for key: String) throws -> Data {
            let obj = try XCTUnwrap(root[key], "Missing golden fixture key: \(key)")
            return try JSONSerialization.data(withJSONObject: obj)
        }

        let devstudio = try AXJSON.decoder.decode(ViewEnvelope<DevStudioList>.self, from: bytes(for: "views/devstudio"))
        XCTAssertFalse(devstudio.data.hosts.isEmpty)
        XCTAssertFalse(devstudio.data.models.isEmpty)

        let devorg = try AXJSON.decoder.decode(ViewEnvelope<DevOrgEnvelope>.self, from: bytes(for: "views/devorg"))
        XCTAssertEqual(devorg.data.org.folders.first?.name, "Backend")

        let devices = try AXJSON.decoder.decode(ViewEnvelope<DevicesView>.self, from: bytes(for: "views/devices"))
        XCTAssertFalse(devices.data.devices.isEmpty)

        let usage = try AXJSON.decoder.decode(ViewEnvelope<UsageView>.self, from: bytes(for: "views/usage"))
        XCTAssertEqual(usage.data.period, "7d")
        let usageRaw = try AXJSON.decoder.decode(ViewEnvelope<JSONValue>.self, from: bytes(for: "views/usage"))
        XCTAssertNotNil(UsageReport(usageRaw.data))

        let approvals = try AXJSON.decoder.decode(ViewEnvelope<ApprovalsView>.self, from: bytes(for: "views/approvals"))
        XCTAssertNotNil(approvals.data.cards)

        let channels = try AXJSON.decoder.decode(ViewEnvelope<ChannelsView>.self, from: bytes(for: "views/channels"))
        XCTAssertFalse(channels.data.channels.isEmpty)

        let events = try AXJSON.decoder.decode(EventsPage.self, from: bytes(for: "events"))
        XCTAssertGreaterThanOrEqual(events.lastSeq, 1)

        let status = try AXJSON.decoder.decode(ServerStatus.self, from: bytes(for: "status"))
        XCTAssertGreaterThanOrEqual(status.lastSeq ?? 0, 1)
        XCTAssertNotNil(status.publicUrl)
    }

    func testDevBrowserNavigationPolicyAllowsPairedPathRelayPrefixAndBlocksOtherTenant() {
        let aliceHub = URL(string: "https://relay.example.com/r/alice")!
        let alicePreview = URL(string: "https://relay.example.com/r/alice/m/v1/app/dev/web/local/5173/index.html")!
        let bobPreview = URL(string: "https://relay.example.com/r/bob/m/v1/app/dev/web/local/5173/index.html")!
        let traversal = URL(string: "https://relay.example.com/r/alice/../bob/m/v1/app/dev/web/local/5173/")!

        XCTAssertTrue(DevBrowserNavigationPolicy.isSafeHubProxyPath(alicePreview, hubBaseURL: aliceHub))
        XCTAssertTrue(DevBrowserNavigationPolicy.shouldAttachAuth(url: alicePreview, hubBaseURL: aliceHub))
        let parsed = DevBrowserNavigationPolicy.parseProxiedHubURL(alicePreview, hubBaseURL: aliceHub)
        XCTAssertEqual(parsed?.host, "local")
        XCTAssertEqual(parsed?.port, 5173)

        XCTAssertFalse(DevBrowserNavigationPolicy.isSafeHubProxyPath(bobPreview, hubBaseURL: aliceHub))
        XCTAssertFalse(DevBrowserNavigationPolicy.shouldAttachAuth(url: bobPreview, hubBaseURL: aliceHub))
        XCTAssertNil(DevBrowserNavigationPolicy.parseProxiedHubURL(bobPreview, hubBaseURL: aliceHub))

        XCTAssertFalse(DevBrowserNavigationPolicy.isSafeHubProxyPath(traversal, hubBaseURL: aliceHub))
        XCTAssertFalse(DevBrowserNavigationPolicy.shouldAttachAuth(url: traversal, hubBaseURL: aliceHub))
    }
}
