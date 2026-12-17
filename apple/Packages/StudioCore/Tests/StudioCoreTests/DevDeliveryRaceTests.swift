import XCTest
@testable import StudioCore

@MainActor
final class DevDeliveryRaceTests: XCTestCase {
    private final class Stub: URLProtocol, @unchecked Sendable {
        static let lock = NSLock()
        nonisolated(unsafe) static var handler: ((Stub) -> Void)?
        override class func canInit(with request: URLRequest) -> Bool { true }
        override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
        override func startLoading() { Self.lock.withLock { Self.handler }?(self) }
        override func stopLoading() {}
        func finish(_ body: String, status: Int = 200) {
            let response = HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil,
                                           headerFields: ["Content-Type": "application/json"])!
            client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: Data(body.utf8))
            client?.urlProtocolDidFinishLoading(self)
        }
    }

    private func store() -> DevStore {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [Stub.self]
        let api = APIClient(config: ServerConfig(baseURL: URL(string: "https://example.test")!, token: "t",
                                                deviceId: "test", deviceName: "test"),
                            session: URLSession(configuration: config))
        return DevStore(client: { api }, cacheURL: nil)
    }

    private func session(_ status: String) -> String {
        """
        {"id":"studio:race","host":"server","source":"studio","title":"Race","repoName":"r","repoPath":"/r",
         "model":"codex:gpt-6.3-astra","status":"\(status)","updatedAt":"2026-12-17T00:00:00.000Z",
         "turnCount":1,"lastLine":"test","streamSeq":12,"turns":[]}
        """
    }

    func testAttachmentBatchFailsRatherThanReturningPartialIDs() async {
        let dev = store()
        let requests = expectation(description: "Only first two files attempted")
        requests.expectedFulfillmentCount = 2
        Stub.lock.withLock {
            Stub.handler = { request in
                requests.fulfill()
                if request.request.value(forHTTPHeaderField: "X-File-Name") == "first.txt" {
                    request.finish(#"{"id":"uploaded-first","url":"/first"}"#)
                } else {
                    request.finish(#"{"error":"upload failed"}"#, status: 500)
                }
            }
        }
        let files = ["first.txt", "second.txt", "third.txt"].map {
            DevDraftAttachment(data: Data("content".utf8), name: $0, contentType: "text/plain")
        }
        let result = await dev.attachAll(files)
        XCTAssertNil(result)
        XCTAssertNotNil(dev.error)
        await fulfillment(of: [requests], timeout: 2)
    }

    func testAttachmentBatchReturnsAllIDsInOrderAndAllowsEmptyBatch() async {
        let dev = store()
        Stub.lock.withLock {
            Stub.handler = { request in
                let name = request.request.value(forHTTPHeaderField: "X-File-Name")!
                request.finish("{\"id\":\"\(name)\",\"url\":\"/file\"}")
            }
        }
        let files = ["one", "two"].map { DevDraftAttachment(data: Data(), name: $0, contentType: "text/plain") }
        let ids = await dev.attachAll(files)
        XCTAssertEqual(ids, ["one", "two"])
        let empty = await dev.attachAll([])
        XCTAssertEqual(empty, [])
    }

    func testLateSummaryCannotOverwriteLiveStatus() async throws {
        let dev = store()
        let initial = try AXJSON.decoder.decode(DevSession.self, from: Data(session("running").utf8))
        dev.details[initial.id] = initial
        dev.upsert(initial)
        let received = expectation(description: "Summary request in flight")
        let pending = PendingRequest()
        Stub.lock.withLock { Stub.handler = { request in pending.set(request); received.fulfill() } }
        let refresh = Task { await dev.refreshSummary(initial.id) }
        await fulfillment(of: [received], timeout: 2)
        dev.apply(.status(sessionId: initial.id, status: "error"), to: initial.id)
        pending.get()?.finish("{\"data\":{\"session\":\(session("idle"))}}")
        let seq = await refresh.value
        XCTAssertNil(seq)
        XCTAssertEqual(dev.details[initial.id]?.status, "error")
        XCTAssertEqual(dev.sessions.first?.status, "error")
    }

    func testNewestSummaryWinsWhenRequestsFinishOutOfOrder() async throws {
        let dev = store()
        let initial = try AXJSON.decoder.decode(DevSession.self, from: Data(session("running").utf8))
        dev.details[initial.id] = initial
        let received = expectation(description: "Old summary in flight")
        let pending = PendingRequest()
        Stub.lock.withLock { Stub.handler = { request in pending.set(request); received.fulfill() } }
        let older = Task { await dev.refreshSummary(initial.id) }
        await fulfillment(of: [received], timeout: 2)
        let fresh = "{\"data\":{\"session\":\(session("error"))}}"
        Stub.lock.withLock { Stub.handler = { $0.finish(fresh) } }
        let seq = await dev.refreshSummary(initial.id)
        XCTAssertEqual(seq, 12)
        pending.get()?.finish("{\"data\":{\"session\":\(session("idle"))}}")
        let staleSeq = await older.value
        XCTAssertNil(staleSeq)
        XCTAssertEqual(dev.details[initial.id]?.status, "error")
    }

    func testStoppedSessionRejectsPendingReconnectSummary() async throws {
        let dev = store()
        let initial = try AXJSON.decoder.decode(DevSession.self, from: Data(session("running").utf8))
        dev.details[initial.id] = initial
        let received = expectation(description: "Reconnect summary in flight")
        let pending = PendingRequest()
        Stub.lock.withLock { Stub.handler = { request in pending.set(request); received.fulfill() } }
        let refresh = Task { await dev.refreshSummary(initial.id) }
        await fulfillment(of: [received], timeout: 2)
        dev.stopFollowing(initial.id)
        pending.get()?.finish("{\"data\":{\"session\":\(session("idle"))}}")
        let seq = await refresh.value
        XCTAssertNil(seq)
        XCTAssertEqual(dev.details[initial.id]?.status, "running")
    }

    private final class PendingRequest: @unchecked Sendable {
        private let lock = NSLock()
        private var request: Stub?
        func set(_ value: Stub) { lock.withLock { request = value } }
        func get() -> Stub? { lock.withLock { request } }
    }
}
