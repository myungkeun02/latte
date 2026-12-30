import XCTest
@testable import StudioCore

@MainActor
final class DevQAFixesTests: XCTestCase {
    private func decodeSession(_ json: String) -> DevSession {
        try! AXJSON.decoder.decode(DevSession.self, from: Data(json.utf8))
    }

    private func makeStore(_ api: APIClient? = nil) -> DevStore {
        DevStore(client: { api }, cacheURL: nil)
    }

    /// SSE `.session` updates carry summaries without paging/subagents; upsert must preserve open detail fields.
    func testUpsertPreservesDetailPagingAndSubagents() {
        let dev = makeStore()
        let fullJson = """
        {
          "id": "mac-node/studio:s1", "host": "mac-node", "source": "studio", "title": "Old Title",
          "repoName": "demo-app", "repoPath": "/tmp/demo-app", "model": "claude:opus", "status": "running",
          "updatedAt": "2026-12-10T10:00:00.000Z", "turnCount": 40, "lastLine": "working",
          "firstIndex": 10, "hasMore": true, "streamSeq": 55, "gitStatus": "M Foo.swift",
          "subagents": [{"id": "sub-1", "title": "Research", "status": "done", "turnCount": 3}],
          "turns": [{"id": "t1", "role": "assistant", "text": "hello", "at": "2026-12-10T10:00:00.000Z", "status": "running"}]
        }
        """
        let summaryJson = """
        {
          "id": "mac-node/studio:s1", "host": "mac-node", "source": "studio", "title": "Renamed Title",
          "repoName": "demo-app", "repoPath": "/tmp/demo-app", "model": "claude:opus", "status": "idle",
          "updatedAt": "2026-12-10T10:05:00.000Z", "turnCount": 41, "lastLine": "finished!"
        }
        """
        let detail = decodeSession(fullJson)
        dev.details[detail.id] = detail
        dev.upsert(decodeSession(summaryJson))

        let merged = dev.details[detail.id]
        XCTAssertEqual(merged?.title, "Renamed Title")
        XCTAssertEqual(merged?.status, "idle")
        XCTAssertEqual(merged?.turns?.count, 1)
        // Stale running turn is finalized once the session becomes idle.
        XCTAssertEqual(merged?.turns?.first?.status, "done")
        XCTAssertEqual(merged?.firstIndex, 10)
        XCTAssertEqual(merged?.hasMore, true)
        XCTAssertEqual(merged?.streamSeq, 55)
        XCTAssertEqual(merged?.gitStatus, "M Foo.swift")
        XCTAssertEqual(merged?.subagents?.count, 1)
    }

    /// SSE `.session` events from other hosts/sources must not leak into a filtered list.
    func testUpsertRespectsActiveHostAndSourceFilters() {
        let dev = makeStore()
        // Clear any disk-cached list from prior runs so we test SSE insertion from an empty list.
        dev.apply(try! AXJSON.decoder.decode(DevStudioList.self, from: Data("{}".utf8)), append: false)
        dev.hostFilter = "mac-node"
        dev.sourceFilter = "claude-code"

        let otherHost = decodeSession(#"{"id":"server/claude:1","host":"server","source":"claude-code","title":"Server","repoName":"r","repoPath":"/r","model":"claude:opus","status":"idle","updatedAt":"2026-12-10T10:00:00.000Z","turnCount":1,"lastLine":"a"}"#)
        let otherSource = decodeSession(#"{"id":"mac-node/studio:2","host":"mac-node","source":"studio","title":"Studio","repoName":"r","repoPath":"/r","model":"claude:opus","status":"idle","updatedAt":"2026-12-10T10:00:00.000Z","turnCount":1,"lastLine":"b"}"#)
        let matching = decodeSession(#"{"id":"mac-node/claude:3","host":"mac-node","source":"claude-code","title":"Match","repoName":"r","repoPath":"/r","model":"claude:opus","status":"idle","updatedAt":"2026-12-10T10:00:00.000Z","turnCount":1,"lastLine":"c"}"#)

        dev.upsert(otherHost)
        dev.upsert(otherSource)
        dev.upsert(matching)

        XCTAssertEqual(dev.sessions.map(\.id), ["mac-node/claude:3"])
    }

    /// Transitioning to idle/error clears stale running turns and tools; empty streaming turns do not blank lastLine.
    func testTerminalStatusReconcilesRunningTurnsAndEmptyTurnKeepsLastLine() {
        let dev = makeStore()
        let s = decodeSession("""
        {
          "id": "mac-node/studio:s2", "host": "mac-node", "source": "studio", "title": "T",
          "repoName": "r", "repoPath": "/r", "model": "claude:opus", "status": "running",
          "updatedAt": "2026-12-10T10:00:00.000Z", "turnCount": 2, "lastLine": "기존 요약",
          "turns": [{
            "id": "a1", "role": "assistant", "text": "", "at": "2026-12-10T10:00:00.000Z", "status": "running",
            "tools": [{"id": "tool-1", "name": "Bash", "summary": "npm test", "status": "running"}]
          }]
        }
        """)
        dev.upsert(s)
        dev.details[s.id] = s

        // Empty streaming turn start must not wipe lastLine.
        dev.apply(.turn(DevTurn(id: "a2", role: "assistant", text: "   ", status: "running")), to: s.id)
        XCTAssertEqual(dev.sessions.first?.lastLine, "기존 요약")

        // Terminal idle status clears stale running status on turns and tools.
        dev.apply(.status(sessionId: s.id, status: "idle"), to: s.id)
        XCTAssertEqual(dev.details[s.id]?.status, "idle")
        XCTAssertEqual(dev.sessions.first?.status, "idle")
        XCTAssertTrue(dev.details[s.id]?.turns?.allSatisfy { !$0.isRunning } == true)
        XCTAssertEqual(dev.details[s.id]?.turns?.first?.tools?.first?.status, "done")
    }

    /// Collab pipeline halted with `needs_owner` must report `.needsYou` phase (matching CollabStepper & attention queue).
    func testCollabNeedsOwnerPhaseAndFleetHostCount() {
        let now = AXJSON.parseDate("2026-12-10T11:00:00.000Z")!
        let s = decodeSession("""
        {
          "id": "mac-node/studio:c1", "host": "mac-node", "source": "studio", "title": "CI 실패",
          "repoName": "sample-app", "repoPath": "/tmp/sample-app", "model": "agy:gemini-4-neon-high", "status": "idle",
          "updatedAt": "2026-12-10T10:00:00.000Z", "turnCount": 5, "lastLine": "막힘",
          "collab": {"kind": "ship", "members": ["agy:gemini-4-neon-high"], "status": "needs_owner", "stage": "implement"}
        }
        """)
        XCTAssertEqual(s.phase(now: now), .needsYou)
        XCTAssertEqual(s.phaseLabel(now: now), "확인 필요")

        let hosts = [DevHost(id: "server", label: "서버 맥", online: true), DevHost(id: "mac-node", label: "개발 맥", online: true)]
        let statsNoSnap = DevFleetStats.compute(hosts: hosts, sessions: [s], attention: nil, now: now)
        XCTAssertEqual(statsNoSnap.needsYou, 1)
        XCTAssertEqual(statsNoSnap.hostStats.first(where: { $0.id == "mac-node" })?.needsYou, 1)
        XCTAssertEqual(statsNoSnap.hostStats.first(where: { $0.id == "server" })?.needsYou, 0)

        // With explicit server attention snapshot including host-less items (both prefixed and local server IDs).
        let snap = DevAttentionSnapshot(items: [
            DevAttentionItem(id: "collab_blocked:mac-node/studio:c1", kind: .collabBlocked, urgent: true, sessionId: "mac-node/studio:c1", host: nil, title: "CI 실패", detail: "막힘", at: now),
            DevAttentionItem(id: "interrupted:studio:local1", kind: .interrupted, urgent: false, sessionId: "studio:local1", host: "", title: "로컬 중단", detail: "중단됨", at: now),
        ])
        let statsWithSnap = DevFleetStats.compute(hosts: hosts, sessions: [s], attention: snap, now: now)
        XCTAssertEqual(statsWithSnap.needsYou, 2)
        XCTAssertEqual(statsWithSnap.hostStats.first(where: { $0.id == "mac-node" })?.needsYou, 1)
        XCTAssertEqual(statsWithSnap.hostStats.first(where: { $0.id == "server" })?.needsYou, 1)
    }

    /// UsageReport must never display an impossible 100% cache hit rate when cacheReadTokens >= uncached inputTokens.
    func testUsageReportGuardsImpossible100PercentCacheHitRate() {
        let jsonGt = """
        {
          "period": "day",
          "combinedTotals": {
            "calls": 120, "failures": 2, "llmCalls": 122, "devStudioTurns": 8,
            "inputTokens": 3000000, "outputTokens": 900000,
            "cacheReadTokens": 4500000, "cacheWriteTokens": 400000,
            "totalTokens": 3900000, "cacheHitRate": 1.0,
            "costKrw": 0, "costUsd": 0, "estKrw": 20000
          }
        }
        """
        let reportGt = UsageReport(try! JSONDecoder().decode(JSONValue.self, from: Data(jsonGt.utf8)))
        XCTAssertEqual(reportGt.cacheHitRate ?? 0, 4_500_000.0 / 7_500_000.0, accuracy: 0.001)

        // Boundary case: cacheReadTokens == inputTokens with legacy 1.0 clamp → 0.5.
        let jsonEq = """
        {
          "period": "day",
          "combinedTotals": {
            "calls": 10, "failures": 0, "inputTokens": 10000, "outputTokens": 1000,
            "cacheReadTokens": 10000, "totalTokens": 11000, "cacheHitRate": 1.0,
            "costKrw": 0, "costUsd": 0, "estKrw": 100
          }
        }
        """
        let reportEq = UsageReport(try! JSONDecoder().decode(JSONValue.self, from: Data(jsonEq.utf8)))
        XCTAssertEqual(reportEq.cacheHitRate ?? 0, 0.5, accuracy: 0.001)
    }

    /// loadEarlier merges with live turns received while the fetch was in flight and avoids duplicates.
    func testLoadEarlierPreservesConcurrentLiveTurns() async {
        final class Stub: URLProtocol {
            nonisolated(unsafe) static var onRequest: ((URLRequest) -> (Int, Data))?
            override class func canInit(with request: URLRequest) -> Bool { true }
            override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
            override func startLoading() {
                let (status, body) = Self.onRequest?(request) ?? (200, Data())
                let resp = HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
                client?.urlProtocol(self, didReceive: resp, cacheStoragePolicy: .notAllowed)
                client?.urlProtocol(self, didLoad: body)
                client?.urlProtocolDidFinishLoading(self)
            }
            override func stopLoading() {}
        }

        let cfg = URLSessionConfiguration.ephemeral
        cfg.protocolClasses = [Stub.self]
        let api = APIClient(config: ServerConfig(baseURL: URL(string: "https://example.test")!, token: "t", deviceId: "test", deviceName: "test"), session: URLSession(configuration: cfg))
        let dev = makeStore(api)

        let initial = decodeSession("""
        {
          "id": "studio:pg", "host": "server", "source": "studio", "title": "Paging",
          "repoName": "r", "repoPath": "/r", "model": "claude:opus", "status": "running",
          "updatedAt": "2026-12-10T10:00:00.000Z", "turnCount": 5, "lastLine": "t3",
          "firstIndex": 2, "hasMore": true,
          "turns": [{"id": "t3", "role": "assistant", "text": "old-loaded", "at": "2026-12-10T10:00:00.000Z"}]
        }
        """)
        dev.details[initial.id] = initial

        Stub.onRequest = { _ in
            // Deterministic synchronization: wait until the MainActor live turn is applied before responding.
            let applied = DispatchSemaphore(value: 0)
            DispatchQueue.main.async {
                dev.apply(.turn(DevTurn(id: "t4-live", role: "assistant", text: "live-arrival")), to: initial.id)
                applied.signal()
            }
            _ = applied.wait(timeout: .now() + 2)
            let payload = """
            {"ok":true,"view":"devstudio","data":{"session":{
              "id":"studio:pg","host":"server","source":"studio","title":"Paging","repoName":"r","repoPath":"/r","model":"claude:opus","status":"running",
              "updatedAt":"2026-12-10T10:00:00.000Z","turnCount":5,"lastLine":"t3","firstIndex":0,"hasMore":false,
              "turns":[
                {"id":"t1","role":"user","text":"first","at":"2026-12-10T09:50:00.000Z"},
                {"id":"t3","role":"assistant","text":"dup-should-skip","at":"2026-12-10T10:00:00.000Z"}
              ]
            }}}
            """
            return (200, Data(payload.utf8))
        }

        await dev.loadEarlier(initial.id)
        let ids = dev.details[initial.id]?.turns?.map(\.id) ?? []
        XCTAssertEqual(ids, ["t1", "t3", "t4-live"])
        XCTAssertEqual(dev.details[initial.id]?.hasMore, false)
        XCTAssertEqual(dev.details[initial.id]?.firstIndex, 0)
    }

    /// A failed network send rolls back the optimistic user turn and restores the previous idle status.
    func testFailedNetworkSendRollsBackOptimisticTurn() async {
        final class FailStub: URLProtocol {
            override class func canInit(with request: URLRequest) -> Bool { true }
            override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
            override func startLoading() {
                let resp = HTTPURLResponse(url: request.url!, statusCode: 500, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
                client?.urlProtocol(self, didReceive: resp, cacheStoragePolicy: .notAllowed)
                client?.urlProtocol(self, didLoad: Data(#"{"ok":false,"error":"boom"}"#.utf8))
                client?.urlProtocolDidFinishLoading(self)
            }
            override func stopLoading() {}
        }

        let cfg = URLSessionConfiguration.ephemeral
        cfg.protocolClasses = [FailStub.self]
        let api = APIClient(config: ServerConfig(baseURL: URL(string: "https://example.test")!, token: "t", deviceId: "test", deviceName: "test"), session: URLSession(configuration: cfg))
        let dev = makeStore(api)

        var s = decodeSession(#"{"id":"studio:fail","host":"server","source":"studio","title":"t","repoName":"r","repoPath":"/r","model":"claude:opus","status":"idle","updatedAt":"2026-12-10T10:00:00.000Z","turnCount":1,"lastLine":"hi"}"#)
        s.turns = [DevTurn(id: "t1", role: "assistant", text: "hi")]
        dev.details[s.id] = s

        let ok = await dev.send(s.id, prompt: "unsent", targets: [], mode: "each", images: [])
        XCTAssertFalse(ok)
        XCTAssertNotNil(dev.error)
        XCTAssertEqual(dev.details[s.id]?.turns?.map(\.text), ["hi"])
        XCTAssertEqual(dev.details[s.id]?.status, "idle")
        dev.close(s.id)
    }

    /// Stale external/mirrored sessions (e.g. finished weeks ago with lingering status="running") must not show as working.
    func testStaleMirroredRunningSessionIsTreatedAsIdle() {
        let now = AXJSON.parseDate("2026-12-10T11:00:00.000Z")!
        let stale = decodeSession("""
        {
          "id": "build-mini/claude:old", "host": "build-mini", "source": "claude-code", "title": "Old external",
          "repoName": "cuditing", "repoPath": "/tmp/cuditing", "model": "claude:opus", "status": "running",
          "updatedAt": "2026-10-26T15:29:42.234Z", "turnCount": 12, "lastLine": "done"
        }
        """)
        XCTAssertTrue(stale.isStaleMirroredRunning(now: now))
        XCTAssertEqual(stale.phase(now: now), .idle)

        // Fresh mirrored session (1 hour ago) still shows as working.
        let freshAt = ISO8601DateFormatter().string(from: now.addingTimeInterval(-3600))
        let fresh = decodeSession("""
        {
          "id": "mac-node/claude:fresh", "host": "mac-node", "source": "claude-code", "title": "Fresh external",
          "repoName": "demo-app", "repoPath": "/tmp/demo-app", "model": "claude:opus", "status": "running",
          "updatedAt": "\(freshAt)", "turnCount": 4, "lastLine": "working"
        }
        """)
        XCTAssertFalse(fresh.isStaleMirroredRunning(now: now))
        XCTAssertEqual(fresh.phase(now: now), .working)

        // Studio sessions managed by Latte are never downgraded by mirrored staleness.
        let studio = decodeSession("""
        {
          "id": "server/studio:long", "host": "server", "source": "studio", "title": "Long studio run",
          "repoName": "ax-devstudio", "repoPath": "/tmp/ax-devstudio", "model": "claude:opus", "status": "running",
          "updatedAt": "2026-10-26T15:29:42.234Z", "turnCount": 4, "lastLine": "working"
        }
        """)
        XCTAssertFalse(studio.isStaleMirroredRunning(now: now))
        XCTAssertTrue(studio.isActivelyBusy(now: now))
        XCTAssertFalse(stale.isActivelyBusy(now: now))
        XCTAssertEqual(studio.phase(now: now), .working)
    }

    /// Stale list summaries must not overwrite any mutable fields (even non-empty ones) or finalize newer running turns.
    func testMergeSummaryGuardsStaleSummaryAndEmptyFields() {
        let dev = makeStore()
        let detail = decodeSession("""
        {
          "id": "studio:live1", "host": "server", "source": "studio", "title": "Keep Title",
          "repoName": "r", "repoPath": "/r", "model": "claude:opus", "participants": ["claude:opus", "codex:gpt-5"],
          "status": "running", "approvalMode": "ask", "effort": "high",
          "updatedAt": "2026-12-10T10:05:00.000Z", "turnCount": 2, "lastLine": "working", "deletable": true,
          "turns": [{"id": "t2", "role": "assistant", "text": "", "at": "2026-12-10T10:05:00.000Z", "status": "running"}]
        }
        """)
        let olderListRow = decodeSession("""
        {
          "id": "studio:live1", "host": "server", "source": "studio", "title": "Stale Title",
          "repoName": "r", "repoPath": "/r", "model": "codex:gpt-5", "participants": ["codex:gpt-5"],
          "status": "idle", "approvalMode": "auto", "effort": "low",
          "updatedAt": "2026-12-10T10:00:00.000Z", "turnCount": 1, "lastLine": "stale", "deletable": false
        }
        """)
        dev.details[detail.id] = detail
        dev.mergeSummary(olderListRow, full: false)
        XCTAssertEqual(dev.details[detail.id]?.title, "Keep Title")
        XCTAssertEqual(dev.details[detail.id]?.model, "claude:opus")
        XCTAssertEqual(dev.details[detail.id]?.participants, ["claude:opus", "codex:gpt-5"])
        XCTAssertEqual(dev.details[detail.id]?.approvalMode, "ask")
        XCTAssertEqual(dev.details[detail.id]?.effort, "high")
        XCTAssertEqual(dev.details[detail.id]?.deletable, true)
        // Older list snapshot must not downgrade status or prematurely finalize a newer running turn.
        XCTAssertEqual(dev.details[detail.id]?.status, "running")
        XCTAssertEqual(dev.details[detail.id]?.turns?.first?.status, "running")
    }

    /// delete() and stop() keep local state intact on failure, return accurate Bool, and only decrement total for sessions in the list.
    func testDeleteAndStopRespectServerResultAndUpdateCounts() async {
        final class ActionStub: URLProtocol {
            static let lock = NSLock()
            nonisolated(unsafe) static var _statusCode = 500
            static var statusCode: Int {
                get { lock.withLock { _statusCode } }
                set { lock.withLock { _statusCode = newValue } }
            }
            override class func canInit(with request: URLRequest) -> Bool { true }
            override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
            override func startLoading() {
                let code = Self.statusCode
                let body = code == 200 ? #"{"ok":true,"data":{}}"# : #"{"ok":false,"error":"fail"}"#
                let resp = HTTPURLResponse(url: request.url!, statusCode: code, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
                client?.urlProtocol(self, didReceive: resp, cacheStoragePolicy: .notAllowed)
                client?.urlProtocol(self, didLoad: Data(body.utf8))
                client?.urlProtocolDidFinishLoading(self)
            }
            override func stopLoading() {}
        }

        let cfg = URLSessionConfiguration.ephemeral
        cfg.protocolClasses = [ActionStub.self]
        let api = APIClient(config: ServerConfig(baseURL: URL(string: "https://example.test")!, token: "t", deviceId: "test", deviceName: "test"), session: URLSession(configuration: cfg))
        let dev = makeStore(api)

        let listJSON = """
        {"hosts":[],"models":[],"repos":[],"total":1,"counts":{"studio":1},"sessions":[
          {"id":"studio:del1","host":"server","source":"studio","title":"Del","repoName":"r","repoPath":"/r","model":"claude:opus","status":"running","updatedAt":"2026-12-10T10:00:00.000Z","turnCount":1,"lastLine":"x"}
        ]}
        """
        let list = try! AXJSON.decoder.decode(DevStudioList.self, from: Data(listJSON.utf8))
        dev.apply(list, append: false)
        dev.details["studio:del1"] = list.sessions[0]
        dev.attention = DevAttentionSnapshot(items: [
            DevAttentionItem(id: "error:studio:del1", kind: .error, urgent: false, sessionId: "studio:del1", host: "server", title: "Del", detail: "err"),
        ])

        // Failed stop keeps status running; failed delete returns false and keeps session and counts.
        ActionStub.statusCode = 500
        await dev.stop("studio:del1")
        XCTAssertEqual(dev.details["studio:del1"]?.status, "running")
        let failedDel = await dev.delete("studio:del1")
        XCTAssertFalse(failedDel)
        XCTAssertEqual(dev.sessions.count, 1)
        XCTAssertEqual(dev.total, 1)
        XCTAssertEqual(dev.counts["studio"], 1)
        let failedReview = await dev.review("studio:del1", reviewer: "codex:gpt-5", focus: "")
        XCTAssertFalse(failedReview)

        // Deleting a session not present in the filtered `sessions` array must not decrement `total`.
        ActionStub.statusCode = 200
        let offListDel = await dev.delete("studio:not-in-list")
        XCTAssertTrue(offListDel)
        XCTAssertEqual(dev.total, 1)

        // Successful review returns true.
        let okReview = await dev.review("studio:del1", reviewer: "codex:gpt-5", focus: "check")
        XCTAssertTrue(okReview)
        dev.stopFollowing("studio:del1")

        // Successful stop transitions to idle; successful delete removes session, decrements counts, clears attention.
        await dev.stop("studio:del1")
        XCTAssertEqual(dev.details["studio:del1"]?.status, "idle")
        let okDel = await dev.delete("studio:del1")
        XCTAssertTrue(okDel)
        XCTAssertTrue(dev.sessions.isEmpty)
        XCTAssertEqual(dev.total, 0)
        XCTAssertEqual(dev.counts["studio"], 0)
        XCTAssertEqual(dev.attention?.counts.total, 0)
    }

    /// Intermediate idle status must not mark running turns done while a collab pipeline is still running.
    func testReconcileTerminalStatusSkipsRunningCollab() {
        let dev = makeStore()
        let s = decodeSession("""
        {
          "id": "studio:collab1", "host": "server", "source": "studio", "title": "Collab",
          "repoName": "r", "repoPath": "/r", "model": "claude:opus", "status": "running",
          "updatedAt": "2026-12-10T10:00:00.000Z", "turnCount": 2, "lastLine": "working",
          "collab": {"kind": "ship", "members": ["claude:opus"], "status": "running", "stage": "review"},
          "turns": [{"id": "t1", "role": "assistant", "text": "reviewing", "at": "2026-12-10T10:00:00.000Z", "status": "running"}]
        }
        """)
        dev.details[s.id] = s
        dev.apply(.status(sessionId: s.id, status: "idle"), to: s.id)
        XCTAssertEqual(dev.details[s.id]?.turns?.first?.status, "running")
    }

    /// Server-provided attention snapshots still exclude archived sessions so badges & fleet stats agree.
    func testEffectiveAttentionExcludesArchivedSessions() {
        let dev = makeStore()
        dev.attention = DevAttentionSnapshot(items: [
            DevAttentionItem(id: "error:studio:keep", kind: .error, urgent: false, sessionId: "studio:keep", host: "server", title: "Keep", detail: "err"),
            DevAttentionItem(id: "permission:studio:arch:p1", kind: .permission, urgent: true, sessionId: "studio:arch", host: "server", title: "Arch", detail: "perm"),
        ])
        var org = DevOrg()
        org.archived = ["studio:arch"]
        dev.org = org
        XCTAssertEqual(dev.effectiveAttention.items.map(\.sessionId), ["studio:keep"])
        XCTAssertEqual(dev.effectiveAttention.counts.total, 1)
        XCTAssertEqual(dev.effectiveAttention.counts.urgent, 0)
        XCTAssertEqual(dev.fleetStats().needsYou, 1)
    }

    /// reloadQuietly discards a stale in-flight list response if a newer reload superseded it.
    func testReloadQuietlyDropsStaleGenerationResponse() async {
        final class RaceStub: URLProtocol {
            static let lock = NSLock()
            nonisolated(unsafe) static var _firstEntered = false
            nonisolated(unsafe) static var releaseFirst = DispatchSemaphore(value: 0)
            nonisolated(unsafe) static var _callCount = 0
            static var firstEntered: Bool { lock.withLock { _firstEntered } }
            static func reset() {
                lock.withLock {
                    _firstEntered = false
                    _callCount = 0
                    releaseFirst = DispatchSemaphore(value: 0)
                }
            }
            override class func canInit(with request: URLRequest) -> Bool { true }
            override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
            override func startLoading() {
                let n: Int = Self.lock.withLock {
                    Self._callCount += 1
                    let c = Self._callCount
                    if c == 1 { Self._firstEntered = true }
                    return c
                }
                let body: String
                if n == 1 {
                    _ = Self.releaseFirst.wait(timeout: .now() + 3)
                    body = #"{"ok":true,"view":"devstudio","data":{"hosts":[],"models":[],"repos":[],"total":1,"sessions":[{"id":"studio:stale","host":"server","source":"studio","title":"Stale","repoName":"r","repoPath":"/r","model":"claude:opus","status":"idle","updatedAt":"2026-12-10T10:00:00.000Z","turnCount":1,"lastLine":"old"}]}}"#
                } else {
                    body = #"{"ok":true,"view":"devstudio","data":{"hosts":[],"models":[],"repos":[],"total":1,"sessions":[{"id":"studio:fresh","host":"server","source":"studio","title":"Fresh","repoName":"r","repoPath":"/r","model":"claude:opus","status":"idle","updatedAt":"2026-12-10T10:05:00.000Z","turnCount":2,"lastLine":"new"}]}}"#
                }
                let resp = HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
                client?.urlProtocol(self, didReceive: resp, cacheStoragePolicy: .notAllowed)
                client?.urlProtocol(self, didLoad: Data(body.utf8))
                client?.urlProtocolDidFinishLoading(self)
            }
            override func stopLoading() {}
        }

        RaceStub.reset()
        let cfg = URLSessionConfiguration.ephemeral
        cfg.protocolClasses = [RaceStub.self]
        let api = APIClient(config: ServerConfig(baseURL: URL(string: "https://example.test")!, token: "t", deviceId: "test", deviceName: "test"), session: URLSession(configuration: cfg))
        let dev = makeStore(api)

        let slowQuiet = Task { await dev.reloadQuietly() }
        for _ in 0..<100 where !RaceStub.firstEntered {
            try? await Task.sleep(for: .milliseconds(10))
        }
        await dev.reload()
        dev.stopListStream()
        XCTAssertEqual(dev.sessions.map(\.id), ["studio:fresh"])
        RaceStub.releaseFirst.signal()
        await slowQuiet.value
        XCTAssertEqual(dev.sessions.map(\.id), ["studio:fresh"])
    }

    /// Two quiet refreshes can finish in reverse order; neither stale rows nor stale filter
    /// metadata may replace the newest snapshot (the old reloadGen was identical for both).
    func testNewestQuietRefreshWinsAndPublishesFilterMetadata() async {
        final class QuietRaceStub: URLProtocol {
            static let lock = NSLock()
            nonisolated(unsafe) static var pending: QuietRaceStub?
            nonisolated(unsafe) static var calls = 0
            static var hasPending: Bool { lock.withLock { pending != nil } }
            override class func canInit(with request: URLRequest) -> Bool { true }
            override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
            override func startLoading() {
                let hold = Self.lock.withLock {
                    Self.calls += 1
                    if Self.calls == 1 { Self.pending = self; return true }
                    return false
                }
                if !hold { finish("fresh") }
            }
            func finish(_ id: String) {
                let body = """
                {"ok":true,"view":"devstudio","data":{"hosts":[],"models":[],"repos":[],"total":1,
                 "sessions":[{"id":"studio:\(id)","host":"server","source":"studio","title":"\(id)",
                 "repoName":"r","repoPath":"/r","model":"codex:gpt-6.3-astra","status":"idle",
                 "updatedAt":"2026-12-17T10:00:00Z","turnCount":1,"lastLine":""}]}}
                """
                client?.urlProtocol(self, didReceive: HTTPURLResponse(url: request.url!, statusCode: 200,
                    httpVersion: nil, headerFields: ["Content-Type": "application/json"])!, cacheStoragePolicy: .notAllowed)
                client?.urlProtocol(self, didLoad: Data(body.utf8))
                client?.urlProtocolDidFinishLoading(self)
            }
            override func stopLoading() {}
        }
        let cfg = URLSessionConfiguration.ephemeral
        cfg.protocolClasses = [QuietRaceStub.self]
        let api = APIClient(config: ServerConfig(baseURL: URL(string: "https://example.test")!, token: "t", deviceId: "test", deviceName: "test"), session: URLSession(configuration: cfg))
        let dev = makeStore(api)
        dev.hostFilter = "server"
        let older = Task { await dev.reloadQuietly() }
        for _ in 0..<100 where !QuietRaceStub.hasPending { try? await Task.sleep(for: .milliseconds(10)) }
        XCTAssertTrue(QuietRaceStub.hasPending)
        await dev.reloadQuietly()
        XCTAssertEqual(dev.sessions.map(\.id), ["studio:fresh"])
        XCTAssertTrue(dev.listFiltered)
        XCTAssertTrue(dev.loadedOnce)
        QuietRaceStub.lock.withLock { QuietRaceStub.pending }?.finish("stale")
        await older.value
        XCTAssertEqual(dev.sessions.map(\.id), ["studio:fresh"])
        QuietRaceStub.lock.withLock { QuietRaceStub.pending = nil }
    }

    /// Reconnecting to a restarted server (lower streamSeq) resets Last-Event-ID instead of getting stuck.
    func testFollowResetsSequenceCursorOnServerRestart() async {
        final class RestartStub: URLProtocol {
            static let lock = NSLock()
            nonisolated(unsafe) static var _seenLastEventIds: [String] = []
            nonisolated(unsafe) static var _detailCalls = 0
            static var seenLastEventIds: [String] { lock.withLock { _seenLastEventIds } }
            static func reset() { lock.withLock { _seenLastEventIds = []; _detailCalls = 0 } }
            override class func canInit(with request: URLRequest) -> Bool { true }
            override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
            override func startLoading() {
                let url = request.url!
                let body: String
                let isStream = url.path.contains("dev/stream")
                if isStream {
                    let header = request.value(forHTTPHeaderField: "Last-Event-ID") ?? ""
                    Self.lock.withLock { Self._seenLastEventIds.append(header) }
                    body = "" // close stream immediately to trigger reconnect
                } else if request.httpMethod == "GET" && url.path.contains("views/devstudio") {
                    let calls: Int = Self.lock.withLock { Self._detailCalls += 1; return Self._detailCalls }
                    let seq = url.query?.contains("limit=1") == true || calls > 1 ? 2 : 42
                    body = """
                    {"ok":true,"view":"devstudio","data":{"session":{
                      "id":"studio:seq","host":"server","source":"studio","title":"Seq","repoName":"r","repoPath":"/r",
                      "model":"claude:opus","status":"running","updatedAt":"2026-12-10T10:00:00.000Z","turnCount":1,"lastLine":"x","streamSeq":\(seq),"turns":[]
                    }}}
                    """
                } else {
                    body = #"{"ok":true,"data":{}}"#
                }
                let resp = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": isStream ? "text/event-stream" : "application/json"])!
                client?.urlProtocol(self, didReceive: resp, cacheStoragePolicy: .notAllowed)
                client?.urlProtocol(self, didLoad: Data(body.utf8))
                client?.urlProtocolDidFinishLoading(self)
            }
            override func stopLoading() {}
        }

        RestartStub.reset()
        let cfg = URLSessionConfiguration.ephemeral
        cfg.protocolClasses = [RestartStub.self]
        let api = APIClient(config: ServerConfig(baseURL: URL(string: "https://example.test")!, token: "t", deviceId: "test", deviceName: "test"), session: URLSession(configuration: cfg))
        let dev = makeStore(api)
        dev.sessionRetryDelay = .milliseconds(20)

        await dev.open("studio:seq")
        for _ in 0..<40 where RestartStub.seenLastEventIds.count < 2 {
            try? await Task.sleep(for: .milliseconds(50))
        }
        dev.stopFollowing("studio:seq")
        let seen = RestartStub.seenLastEventIds
        XCTAssertGreaterThanOrEqual(seen.count, 2)
        XCTAssertEqual(seen[0], "42")
        XCTAssertEqual(seen[1], "2")
    }

    /// Reconnecting the list SSE stream triggers both a quiet list reload and an attention refresh.
    func testListStreamReconnectRefreshesListAndAttention() async {
        final class ListReconnectStub: URLProtocol {
            static let lock = NSLock()
            nonisolated(unsafe) static var _streamConnects = 0
            nonisolated(unsafe) static var _listFetches = 0
            nonisolated(unsafe) static var _attentionFetches = 0
            static var counts: (Int, Int, Int) { lock.withLock { (_streamConnects, _listFetches, _attentionFetches) } }
            static func reset() { lock.withLock { _streamConnects = 0; _listFetches = 0; _attentionFetches = 0 } }
            override class func canInit(with request: URLRequest) -> Bool { true }
            override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
            override func startLoading() {
                let url = request.url!
                let isStream = url.path.contains("dev/stream")
                let body: String
                if isStream {
                    Self.lock.withLock { Self._streamConnects += 1 }
                    body = "" // close stream to force reconnect
                } else if url.query?.contains("attention=1") == true {
                    Self.lock.withLock { Self._attentionFetches += 1 }
                    body = #"{"ok":true,"view":"devstudio","data":{"items":[],"snoozed":[],"counts":{"total":0,"urgent":0,"snoozed":0,"byKind":{}}}}"#
                } else {
                    Self.lock.withLock { Self._listFetches += 1 }
                    body = #"{"ok":true,"view":"devstudio","data":{"hosts":[],"models":[],"repos":[],"total":1,"sessions":[{"id":"studio:reconn","host":"server","source":"studio","title":"Reconnected","repoName":"r","repoPath":"/r","model":"claude:opus","status":"idle","updatedAt":"2026-12-10T10:05:00.000Z","turnCount":1,"lastLine":"ok"}]}}"#
                }
                let resp = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": isStream ? "text/event-stream" : "application/json"])!
                client?.urlProtocol(self, didReceive: resp, cacheStoragePolicy: .notAllowed)
                client?.urlProtocol(self, didLoad: Data(body.utf8))
                client?.urlProtocolDidFinishLoading(self)
            }
            override func stopLoading() {}
        }

        ListReconnectStub.reset()
        let cfg = URLSessionConfiguration.ephemeral
        cfg.protocolClasses = [ListReconnectStub.self]
        let api = APIClient(config: ServerConfig(baseURL: URL(string: "https://example.test")!, token: "t", deviceId: "test", deviceName: "test"), session: URLSession(configuration: cfg))
        let dev = makeStore(api)
        dev.listRetryDelay = .milliseconds(20)

        await dev.reload()
        for _ in 0..<40 where ListReconnectStub.counts.0 < 2 {
            try? await Task.sleep(for: .milliseconds(50))
        }
        dev.stopListStream()
        let (streamConnects, listFetches, attentionFetches) = ListReconnectStub.counts
        XCTAssertGreaterThanOrEqual(streamConnects, 2)
        XCTAssertGreaterThanOrEqual(listFetches, 2)
        XCTAssertGreaterThanOrEqual(attentionFetches, 1)
    }

    /// Archived sessions are excluded from `waiting` just like `running` and `effectiveAttention`.
    func testWaitingExcludesArchivedSessions() {
        let dev = makeStore()
        dev.apply(try! AXJSON.decoder.decode(DevStudioList.self, from: Data("{}".utf8)), append: false)
        let active = decodeSession("""
        {"id":"studio:w1","host":"server","source":"studio","title":"Active","repoName":"r","repoPath":"/r","model":"claude:opus","status":"idle","updatedAt":"2026-12-10T10:05:00.000Z","turnCount":1,"lastLine":"w","waiting":{"kind":"permission","id":"p1","title":"Bash","count":1}}
        """)
        let archived = decodeSession("""
        {"id":"studio:w2","host":"server","source":"studio","title":"Arch","repoName":"r","repoPath":"/r","model":"claude:opus","status":"idle","updatedAt":"2026-12-10T10:06:00.000Z","turnCount":1,"lastLine":"w","waiting":{"kind":"permission","id":"p2","title":"Bash","count":1}}
        """)
        dev.upsert(active)
        dev.upsert(archived)
        var org = DevOrg()
        org.archived = ["studio:w2"]
        dev.org = org
        XCTAssertEqual(dev.waiting.map(\.id), ["studio:w1"])
    }

    /// v1 servers returning 404 on `/dev/stream` poll `reloadQuietly()` once per cycle and never hit v2 attention.
    func testListStreamV1NotFoundPollsOnceWithoutAttention() async {
        final class V1Stub: URLProtocol {
            static let lock = NSLock()
            nonisolated(unsafe) static var _streamCalls = 0
            nonisolated(unsafe) static var _listFetches = 0
            nonisolated(unsafe) static var _attentionFetches = 0
            static var counts: (Int, Int, Int) { lock.withLock { (_streamCalls, _listFetches, _attentionFetches) } }
            static func reset() { lock.withLock { _streamCalls = 0; _listFetches = 0; _attentionFetches = 0 } }
            override class func canInit(with request: URLRequest) -> Bool { true }
            override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
            override func startLoading() {
                let url = request.url!
                if url.path.contains("dev/stream") {
                    Self.lock.withLock { Self._streamCalls += 1 }
                    let resp = HTTPURLResponse(url: url, statusCode: 404, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
                    client?.urlProtocol(self, didReceive: resp, cacheStoragePolicy: .notAllowed)
                    client?.urlProtocol(self, didLoad: Data(#"{"ok":false,"error":"not found"}"#.utf8))
                    client?.urlProtocolDidFinishLoading(self)
                    return
                }
                let body: String
                if url.query?.contains("attention=1") == true {
                    Self.lock.withLock { Self._attentionFetches += 1 }
                    body = #"{"ok":true,"view":"devstudio","data":{"items":[],"snoozed":[],"counts":{"total":0,"urgent":0,"snoozed":0,"byKind":{}}}}"#
                } else {
                    Self.lock.withLock { Self._listFetches += 1 }
                    body = #"{"ok":true,"view":"devstudio","data":{"hosts":[],"models":[],"repos":[],"total":0,"sessions":[]}}"#
                }
                let resp = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
                client?.urlProtocol(self, didReceive: resp, cacheStoragePolicy: .notAllowed)
                client?.urlProtocol(self, didLoad: Data(body.utf8))
                client?.urlProtocolDidFinishLoading(self)
            }
            override func stopLoading() {}
        }

        V1Stub.reset()
        let cfg = URLSessionConfiguration.ephemeral
        cfg.protocolClasses = [V1Stub.self]
        let api = APIClient(config: ServerConfig(baseURL: URL(string: "https://example.test")!, token: "t", deviceId: "test", deviceName: "test"), session: URLSession(configuration: cfg))
        let dev = makeStore(api)
        dev.v1PollDelay = .milliseconds(25)

        await dev.reload() // 1 initial list fetch
        for _ in 0..<40 where V1Stub.counts.0 < 3 {
            try? await Task.sleep(for: .milliseconds(25))
        }
        dev.stopListStream()
        let (streamCalls, listFetches, attentionFetches) = V1Stub.counts
        // Each 404 cycle performs exactly one reloadQuietly (no double reload from `reconnected`) and zero attention calls.
        XCTAssertEqual(attentionFetches, 0)
        XCTAssertLessThanOrEqual(listFetches, streamCalls + 1)
    }

    /// send() clears any stale store error before invoking the network action so unrelated messages never leak.
    func testSendClearsStaleErrorBeforeSending() async {
        final class OkStub: URLProtocol {
            override class func canInit(with request: URLRequest) -> Bool { true }
            override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
            override func startLoading() {
                let resp = HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
                client?.urlProtocol(self, didReceive: resp, cacheStoragePolicy: .notAllowed)
                client?.urlProtocol(self, didLoad: Data(#"{"ok":true,"data":{}}"#.utf8))
                client?.urlProtocolDidFinishLoading(self)
            }
            override func stopLoading() {}
        }

        let cfg = URLSessionConfiguration.ephemeral
        cfg.protocolClasses = [OkStub.self]
        let api = APIClient(config: ServerConfig(baseURL: URL(string: "https://example.test")!, token: "t", deviceId: "test", deviceName: "test"), session: URLSession(configuration: cfg))
        let dev = makeStore(api)
        dev.error = "stale prior error"
        let s = decodeSession(#"{"id":"studio:ok","host":"server","source":"studio","title":"ok","repoName":"r","repoPath":"/r","model":"claude:opus","status":"idle","updatedAt":"2026-12-10T10:00:00.000Z","turnCount":1,"lastLine":"hi"}"#)
        dev.details[s.id] = s

        let ok = await dev.send(s.id, prompt: "hello", targets: [], mode: "each", images: [])
        dev.close(s.id)
        XCTAssertTrue(ok)
        XCTAssertNil(dev.error)
    }
}
