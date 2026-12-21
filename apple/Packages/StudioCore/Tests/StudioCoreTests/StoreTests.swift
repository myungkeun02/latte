import XCTest
@testable import StudioCore

@MainActor
final class StoreTests: XCTestCase {
    func event(_ json: String) -> AppEvent { try! AXJSON.decoder.decode(AppEvent.self, from: Data(json.utf8)) }

    private func isolatedCache() -> (EventCache, URL) {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("store-test-\(UUID().uuidString)", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return (EventCache(directory: dir), dir)
    }

    func testIngestOrdersDedupesAndClosesCards() {
        let (cache, dir) = isolatedCache()
        defer { try? FileManager.default.removeItem(at: dir) }
        let s = AppStore(cache: cache)
        s.ingest(event(#"{"type":"message","seq":3,"at":"2026-12-02T01:00:00Z","role":"assistant","text":"b"}"#), live: false)
        s.ingest(event(#"{"type":"message","seq":1,"at":"2026-12-02T00:00:00Z","role":"assistant","text":"a"}"#), live: false)
        s.ingest(event(#"{"type":"message","seq":3,"at":"2026-12-02T01:00:00Z","role":"assistant","text":"b"}"#), live: false)
        XCTAssertEqual(s.timeline("").map(\.seq), [1, 3])
        s.ingest(event(#"{"type":"card","seq":4,"at":"2026-12-02T01:00:00Z","cardId":"c1","summary":"s","channel":"결재"}"#), live: false)
        XCTAssertEqual(s.openCards.count, 1)
        s.ingest(event(#"{"type":"card_closed","seq":5,"at":"2026-12-02T01:00:00Z","cardId":"c1","state":"approved"}"#), live: false)
        XCTAssertEqual(s.openCards.count, 0)
        XCTAssertEqual(s.closedCards["c1"]?.state, "approved")
    }

    func testReadSyncClearsUnread() {
        let (cache, dir) = isolatedCache()
        defer { try? FileManager.default.removeItem(at: dir) }
        let s = AppStore(cache: cache)
        s.ingest(event(#"{"type":"message","seq":10,"at":"2026-12-02T01:00:00Z","role":"assistant","text":"x","channel":"개발"}"#), live: false)
        XCTAssertEqual(s.unread("개발"), 1)
        s.ingest(event(#"{"type":"read","seq":11,"at":"2026-12-02T01:00:00Z","channel":"개발","upTo":10}"#), live: false)
        XCTAssertEqual(s.unread("개발"), 0)
    }

    /// Sending in a dev session adds the owner's turn at once (this crashed with an exclusivity violation before).
    func testDevSendAddsOptimisticTurn() async {
        final class OKProtocol: URLProtocol, @unchecked Sendable {
            override class func canInit(with request: URLRequest) -> Bool { true }
            override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
            override func startLoading() {
                let res = HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
                client?.urlProtocol(self, didReceive: res, cacheStoragePolicy: .notAllowed)
                client?.urlProtocol(self, didLoad: Data(#"{"ok":true,"data":{"ok":true}}"#.utf8))
                client?.urlProtocolDidFinishLoading(self)
            }
            override func stopLoading() {}
        }
        let cfg = URLSessionConfiguration.ephemeral
        cfg.protocolClasses = [OKProtocol.self]
        let api = APIClient(config: ServerConfig(baseURL: URL(string: "http://127.0.0.1:1")!, token: "t", deviceId: "d", deviceName: "d"), session: URLSession(configuration: cfg))
        let dev = DevStore(client: { api }, cacheURL: nil)
        let json = #"{"id":"claude:abc","source":"claude-code","title":"t","repoName":"r","repoPath":"/x","model":"claude-opus-5-5","status":"idle","updatedAt":"2026-12-01T00:00:00.000Z","turnCount":1,"lastLine":"hi"}"#
        var s = try! AXJSON.decoder.decode(DevSession.self, from: Data(json.utf8))
        s.turns = [DevTurn(id: "t1", role: "assistant", text: "hi")]
        dev.details[s.id] = s
        let optImg = DevImageRef(id: "img1", url: "dev/attach/img1", name: "shot.png", contentType: "image/png", size: 4, kind: "image", localData: Data([0x89, 0x50, 0x4E, 0x47]))
        await dev.send(s.id, prompt: "다음", targets: [], mode: "relay", images: ["img1"], optimisticImages: [optImg])
        XCTAssertEqual(dev.details[s.id]?.turns?.map(\.text), ["hi", "다음"])
        XCTAssertEqual(dev.details[s.id]?.turns?.last?.images?.first?.id, "img1")
        XCTAssertEqual(dev.details[s.id]?.turns?.last?.images?.first?.localData, Data([0x89, 0x50, 0x4E, 0x47]))
        // Simulate an older server echoing the user turn without `images`: optimistic images stay visible.
        let echoed = DevTurn(id: "srv-user-1", role: "user", text: "다음")
        dev.apply(.turn(echoed), to: s.id)
        XCTAssertEqual(dev.details[s.id]?.turns?.last?.id, "srv-user-1")
        XCTAssertEqual(dev.details[s.id]?.turns?.last?.images?.first?.id, "img1")
        XCTAssertEqual(dev.details[s.id]?.status, "running")
        dev.close(s.id)
    }

    /// A live agent's approval card arrives on the running turn and the owner's answer shows at once.
    func testDevPermissionEventAndAnswer() async {
        let dev = DevStore(client: { nil }, cacheURL: nil)
        let json = #"{"id":"claude:abc","source":"claude-code","title":"t","repoName":"r","repoPath":"/x","model":"claude-opus-5-5","status":"running","updatedAt":"2026-12-01T00:00:00.000Z","turnCount":1,"lastLine":"hi"}"#
        var s = try! AXJSON.decoder.decode(DevSession.self, from: Data(json.utf8))
        s.turns = [DevTurn(id: "a1", role: "assistant", text: "", status: "running")]
        dev.details[s.id] = s
        let msg = SSEMessage(event: "permission", id: "9", data: #"{"sessionId":"claude:abc","turnId":"a1","permission":{"id":"p-1","tool":"Bash","title":"npm i left-pad","kind":"execute","state":"pending","at":"2026-12-02T00:00:00Z"}}"#)
        guard let ev = DevStreamEvent.parse(msg) else { return XCTFail("permission event did not parse") }
        dev.apply(ev, to: s.id)
        XCTAssertEqual(dev.details[s.id]?.turns?.first?.pendingPermission?.title, "npm i left-pad")
        await dev.answer(s.id, permission: dev.details[s.id]!.turns!.first!.permissions!.first!, decision: "allow_session")
        // offline/network failure rolls back optimistic state to pending (only 410/404 marks expired)
        XCTAssertNotNil(dev.details[s.id]?.turns?.first?.pendingPermission)
        XCTAssertEqual(dev.details[s.id]?.turns?.first?.permissions?.first?.state, "pending")
        // once marked expired, stale pending -> allowed transitions are ignored
        dev.setPermission(s.id, "p-1", from: "pending", to: "expired", forSession: false)
        dev.setPermission(s.id, "p-1", from: "pending", to: "allowed", forSession: true)
        XCTAssertEqual(dev.details[s.id]?.turns?.first?.permissions?.first?.state, "expired")
        // an update for the same card replaces it
        dev.apply(DevStreamEvent.parse(SSEMessage(event: "permission", id: "10", data: #"{"sessionId":"claude:abc","turnId":"a1","permission":{"id":"p-1","tool":"Bash","title":"npm i left-pad","kind":"execute","state":"allowed","forSession":true}}"#))!, to: s.id)
        XCTAssertEqual(dev.details[s.id]?.turns?.first?.permissions?.count, 1)
        XCTAssertEqual(dev.details[s.id]?.turns?.first?.permissions?.first?.forSession, true)
    }

    func testMessageLiveFieldDecodes() throws {
        let json = #"{"type":"message","seq":7,"at":"2026-12-03T00:00:00Z","role":"assistant","text":"로그인해 주세요","live":{"view":"browser-live","reason":"login","url":"https://example.com/login"}}"#
        let dec = JSONDecoder(); dec.dateDecodingStrategy = .iso8601
        let e = try dec.decode(AppEvent.self, from: Data(json.utf8))
        XCTAssertEqual(e.live?.isBrowser, true)
        XCTAssertEqual(e.live?.why, "로그인이 필요해요")
        XCTAssertEqual(e.live?.url, "https://example.com/login")
        let plain = try dec.decode(AppEvent.self, from: Data(#"{"type":"message","seq":8,"at":"2026-12-03T00:00:00Z","live":"bogus"}"#.utf8))
        XCTAssertNil(plain.live)
    }
}
