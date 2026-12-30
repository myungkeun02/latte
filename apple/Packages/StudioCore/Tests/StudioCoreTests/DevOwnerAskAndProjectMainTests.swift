import XCTest
@testable import StudioCore

private final class OwnerAskStubProtocol: URLProtocol, @unchecked Sendable {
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

private final class AskTestRecorder: @unchecked Sendable {
    private let lock = NSLock()
    var failMain = false
    var bodies: [[String: Any]] = []
    var calls: [(String, [String: Any])] = []

    func recordBody(_ b: [String: Any]) {
        lock.lock(); defer { lock.unlock() }
        bodies.append(b)
    }
    func recordCall(_ name: String, _ b: [String: Any]) {
        lock.lock(); defer { lock.unlock() }
        calls.append((name, b))
    }
    func shouldFailMain() -> Bool {
        lock.lock(); defer { lock.unlock() }
        return failMain
    }
    func setFailMain(_ v: Bool) {
        lock.lock(); defer { lock.unlock() }
        failMain = v
    }
    func snapshotBodies() -> [[String: Any]] {
        lock.lock(); defer { lock.unlock() }
        return bodies
    }
    func snapshotCalls() -> [(String, [String: Any])] {
        lock.lock(); defer { lock.unlock() }
        return calls
    }
}

private func stubJSONResponse(_ url: URL, status: Int = 200, _ body: String) -> (HTTPURLResponse, Data) {
    let resp = HTTPURLResponse(url: url, statusCode: status, httpVersion: "HTTP/1.1", headerFields: ["Content-Type": "application/json"])!
    return (resp, Data(body.utf8))
}

private func stubRequestBody(_ req: URLRequest) -> [String: Any]? {
    let data: Data?
    if let body = req.httpBody {
        data = body
    } else if let stream = req.httpBodyStream {
        stream.open()
        defer { stream.close() }
        var buf = Data()
        var chunk = [UInt8](repeating: 0, count: 4096)
        while stream.hasBytesAvailable {
            let n = stream.read(&chunk, maxLength: chunk.count)
            if n > 0 { buf.append(chunk, count: n) } else { break }
        }
        data = buf
    } else {
        data = nil
    }
    guard let data else { return nil }
    return (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
}

/// Thread-safe `?asks=1` stub state for the ghost-card regression tests (optionally blocks mid-flight).
private final class GhostAsksStub: @unchecked Sendable {
    private let lock = NSLock()
    private var _asks = "[]"
    private var _detail = "null"
    private var _asksRequests = 0
    var gate: DispatchSemaphore?
    var asks: String {
        get { lock.lock(); defer { lock.unlock() }; return _asks }
        set { lock.lock(); _asks = newValue; lock.unlock() }
    }
    var detail: String {
        get { lock.lock(); defer { lock.unlock() }; return _detail }
        set { lock.lock(); _detail = newValue; lock.unlock() }
    }
    var asksRequests: Int { lock.lock(); defer { lock.unlock() }; return _asksRequests }

    func handle(_ req: URLRequest) -> (HTTPURLResponse, Data) {
        let url = req.url!
        let query = url.query ?? ""
        if query.contains("asks=1") {
            lock.lock(); _asksRequests += 1; let body = _asks; let gate = self.gate; lock.unlock()
            _ = gate?.wait(timeout: .now() + 5)
            return stubJSONResponse(url, #"{"ok":true,"data":{"asks":\#(body)}}"#)
        }
        if query.contains("session=") {
            return stubJSONResponse(url, #"{"ok":true,"data":{"session":\#(detail)}}"#)
        }
        return stubJSONResponse(url, #"{"ok":true,"data":{}}"#)
    }
}

@MainActor
private final class OwnerAskClientBox {
    var api: APIClient?
}

@MainActor
final class DevOwnerAskAndProjectMainTests: XCTestCase {
    private func makeClient(_ handler: @escaping @Sendable (URLRequest) throws -> (HTTPURLResponse, Data)) -> APIClient {
        OwnerAskStubProtocol.handler = handler
        let cfg = URLSessionConfiguration.ephemeral
        cfg.protocolClasses = [OwnerAskStubProtocol.self]
        let session = URLSession(configuration: cfg)
        return APIClient(config: ServerConfig(baseURL: URL(string: "http://127.0.0.1:9999")!, token: "tok", deviceId: "d1", deviceName: "Test"), session: session)
    }

    private func decodeSession(_ json: String) throws -> DevSession {
        try AXJSON.decoder.decode(DevSession.self, from: Data(json.utf8))
    }

    /// Contract & backward compatibility: decodes both full PR #345 fields and minimal old-server payloads leniently.
    func testDevOwnerAskLenientDecodingNewAndLegacy() throws {
        let fullJSON = """
        {
          "id": "ask-1a2b3c4d",
          "question": "배포 대상 환경을 어디로 할까요?",
          "options": ["스테이징", "프로덕션"],
          "allowText": true,
          "urgent": true,
          "state": "answered",
          "answer": "프로덕션",
          "choice": "프로덕션",
          "sessionId": "mac-node/studio:child",
          "askerTitle": "배포 자동화 워커",
          "parentSessionId": "mac-node/studio:coord",
          "parentTitle": "데모 프로젝트 메인",
          "host": "mac-node",
          "model": "claude:sonnet",
          "at": "2026-12-15T10:00:00.000Z",
          "answeredAt": "2026-12-15T10:01:00.000Z",
          "expiresAt": "2026-12-15T10:10:00.000Z"
        }
        """
        let full = try AXJSON.decoder.decode(DevOwnerAsk.self, from: Data(fullJSON.utf8))
        XCTAssertEqual(full.id, "ask-1a2b3c4d")
        XCTAssertEqual(full.options, ["스테이징", "프로덕션"])
        XCTAssertTrue(full.allowsFreeText)
        XCTAssertEqual(full.urgent, true)
        XCTAssertTrue(full.isAnswered)
        XCTAssertEqual(full.choice, "프로덕션")
        XCTAssertEqual(full.resolvedAnswer, "프로덕션")
        XCTAssertEqual(full.sessionId, "mac-node/studio:child")
        XCTAssertEqual(full.askerTitle, "배포 자동화 워커")
        XCTAssertEqual(full.parentSessionId, "mac-node/studio:coord")
        XCTAssertEqual(full.parentTitle, "데모 프로젝트 메인")
        XCTAssertEqual(full.host, "mac-node")
        XCTAssertTrue(full.isFromChild)
        XCTAssertNotNil(full.answeredAt)
        XCTAssertNotNil(full.expiresAt)

        // Legacy minimal payload (no allowText, choice, askerTitle, parentSessionId, host, expiresAt)
        let legacyJSON = #"{"id":"ask-old","question":"기존 질문","state":"pending"}"#
        let legacy = try AXJSON.decoder.decode(DevOwnerAsk.self, from: Data(legacyJSON.utf8))
        XCTAssertEqual(legacy.id, "ask-old")
        XCTAssertTrue(legacy.isPending)
        XCTAssertTrue(legacy.allowsFreeText)
        XCTAssertFalse(legacy.isFromChild)
        XCTAssertNil(legacy.resolvedAnswer)
    }

    /// Session summary decodes `openAsks`, `latestAsk`, `projectMain`, and treats open asks as `.needsYou`.
    func testSessionSummaryOpenAsksAndLegacyFallback() throws {
        let withAsk = try decodeSession("""
        {
          "id": "mac-node/studio:coord", "host": "mac-node", "source": "studio", "title": "데모 프로젝트 메인",
          "repoName": "demo-app", "repoPath": "/tmp/demo-app", "model": "claude:opus",
          "status": "idle", "updatedAt": "2026-12-15T10:05:00.000Z", "turnCount": 8, "lastLine": "진행 중",
          "projectId": "demo-project", "projectMain": true, "openAsks": 2,
          "latestAsk": {
            "id": "ask-1", "question": "로그인 화면 유지할까요?", "options": ["유지", "간소화"],
            "allowText": true, "state": "pending",
            "sessionId": "mac-node/studio:child", "askerTitle": "앱 UI 워커",
            "parentSessionId": "mac-node/studio:coord", "at": "2026-12-15T10:04:00.000Z"
          }
        }
        """)
        XCTAssertEqual(withAsk.openAskCount, 2)
        XCTAssertEqual(withAsk.phase(), .needsYou)
        XCTAssertEqual(withAsk.projectMain, true)
        XCTAssertEqual(withAsk.latestAsk?.askerTitle, "앱 UI 워커")

        // Old server without openAsks / latestAsk / projectMain
        let legacy = try decodeSession("""
        {
          "id": "server/studio:old", "host": "server", "source": "studio", "title": "구서버 세션",
          "repoName": "ax-devstudio", "repoPath": "/tmp/ax-devstudio", "model": "claude:opus",
          "status": "idle", "updatedAt": "2026-12-15T10:00:00.000Z", "turnCount": 2, "lastLine": "done",
          "waiting": {"kind": "owner_ask", "id": "ask-legacy", "title": "기존 대기 질문", "count": 1}
        }
        """)
        XCTAssertEqual(legacy.openAskCount, 1)
        XCTAssertNil(legacy.projectMain)
        XCTAssertEqual(legacy.phase(), .needsYou)
    }

    /// Child-to-coordinator SSE `owner_ask` event without matching turnId still renders in `extraAsks` and collapses when settled.
    func testChildAskRoutedToCoordinatorSSEAndCollapsedAfterAnswer() throws {
        let dev = DevStore(client: { nil }, cacheURL: nil)
        let coord = try decodeSession("""
        {
          "id": "mac-node/studio:coord", "host": "mac-node", "source": "studio", "title": "데모 프로젝트 메인",
          "repoName": "demo-app", "repoPath": "/r", "model": "claude:opus", "status": "idle",
          "updatedAt": "2026-12-15T10:00:00.000Z", "turnCount": 1, "lastLine": "ready",
          "turns": [{"id": "coord-t1", "role": "assistant", "text": "워커에 맡겼어요.", "at": "2026-12-15T10:00:00.000Z", "status": "done"}]
        }
        """)
        dev.upsert(coord)
        dev.details[coord.id] = coord

        let sseCreate = SSEMessage(
            event: "owner_ask",
            id: "12",
            data: """
            {
              "sessionId": "mac-node/studio:coord",
              "turnId": "child-turn-99",
              "ask": {
                "id": "ask-child-1",
                "question": "캐시 만료 주기를 어떻게 잡을까요?",
                "options": ["5분", "30분", "수동 갱신"],
                "allowText": true,
                "state": "pending",
                "sessionId": "mac-node/studio:child",
                "askerTitle": "캐시 레이어 워커",
                "parentSessionId": "mac-node/studio:coord",
                "parentTitle": "데모 프로젝트 메인",
                "at": "2026-12-15T10:01:00.000Z"
              }
            }
            """
        )
        let ev = try XCTUnwrap(DevStreamEvent.parse(sseCreate))
        dev.apply(ev, to: coord.id)

        XCTAssertEqual(dev.effectiveOpenAsks.map(\.id), ["ask-child-1"])
        XCTAssertEqual(dev.extraAsks(for: coord.id).count, 1)
        XCTAssertEqual(dev.extraAsks(for: coord.id).first?.askerTitle, "캐시 레이어 워커")
        XCTAssertEqual(dev.openAskCount(for: dev.sessions.first!), 1)

        // Settled SSE arrives: removed from openAsks, stays collapsed in coordinator's extraAsks with chosen answer.
        let sseAnswered = SSEMessage(
            event: "owner_ask",
            id: "13",
            data: """
            {
              "sessionId": "mac-node/studio:coord",
              "turnId": "child-turn-99",
              "ask": {
                "id": "ask-child-1",
                "question": "캐시 만료 주기를 어떻게 잡을까요?",
                "options": ["5분", "30분", "수동 갱신"],
                "allowText": true,
                "state": "answered",
                "answer": "30분",
                "choice": "30분",
                "sessionId": "mac-node/studio:child",
                "askerTitle": "캐시 레이어 워커",
                "parentSessionId": "mac-node/studio:coord",
                "at": "2026-12-15T10:01:00.000Z",
                "answeredAt": "2026-12-15T10:02:00.000Z"
              }
            }
            """
        )
        let ev2 = try XCTUnwrap(DevStreamEvent.parse(sseAnswered))
        dev.apply(ev2, to: coord.id)

        XCTAssertTrue(dev.effectiveOpenAsks.isEmpty)
        let settled = try XCTUnwrap(dev.extraAsks(for: coord.id).first)
        XCTAssertTrue(settled.isAnswered)
        XCTAssertEqual(settled.resolvedAnswer, "30분")
        XCTAssertEqual(dev.openAskCount(for: dev.sessions.first!), 0)
    }

    /// `answerAsk` sends `choice` or `text` (with legacy `answer` fallback), parses returned `ask`, and clears open asks.
    func testAnswerAskSendsChoiceAndTextPayloads() async throws {
        let rec = AskTestRecorder()
        let api = makeClient { req in
            let url = req.url!
            if url.path.hasSuffix("/answerAsk") {
                let b = stubRequestBody(req) ?? [:]
                rec.recordBody(b)
                let askId = (b["askId"] as? String) ?? "ask-1"
                let choice = b["choice"] as? String
                let text = b["text"] as? String
                let ans = choice ?? text ?? ""
                let choiceJSON = choice.map { ",\"choice\":\"\($0)\"" } ?? ""
                return stubJSONResponse(url, """
                {"ok":true,"data":{"sessionId":"mac-node/studio:child","ask":{"id":"\(askId)","question":"Q","state":"answered","answer":"\(ans)"\(choiceJSON),"sessionId":"mac-node/studio:child","parentSessionId":"mac-node/studio:coord"}}}
                """)
            }
            if url.query?.contains("asks=1") == true {
                return stubJSONResponse(url, #"{"ok":true,"data":{"asks":[]}}"#)
            }
            if url.query?.contains("attention=1") == true {
                return stubJSONResponse(url, #"{"ok":true,"data":{"items":[],"snoozed":[],"counts":{"total":0,"urgent":0,"snoozed":0,"byKind":{}}}}"#)
            }
            return stubJSONResponse(url, #"{"ok":true,"data":{}}"#)
        }
        let dev = DevStore(client: { api }, cacheURL: nil)
        dev.openAsks = [
            DevOwnerAsk(id: "ask-c", question: "환경 선택", options: ["스테이징", "프로덕션"], sessionId: "mac-node/studio:child", parentSessionId: "mac-node/studio:coord"),
            DevOwnerAsk(id: "ask-t", question: "직접 입력", options: ["A", "B"], sessionId: "mac-node/studio:child", parentSessionId: "mac-node/studio:coord"),
        ]

        let ok1 = await dev.answerAsk("mac-node/studio:child", askId: "ask-c", choice: "프로덕션", text: nil)
        XCTAssertTrue(ok1)
        let bodies1 = rec.snapshotBodies()
        XCTAssertEqual(bodies1.first?["askId"] as? String, "ask-c")
        XCTAssertEqual(bodies1.first?["choice"] as? String, "프로덕션")
        XCTAssertEqual(bodies1.first?["answer"] as? String, "프로덕션")
        XCTAssertNil(bodies1.first?["text"])

        let ok2 = await dev.answerAsk(nil, askId: "ask-t", choice: nil, text: "카나리 먼저 배포해요")
        XCTAssertTrue(ok2)
        let bodies2 = rec.snapshotBodies()
        XCTAssertEqual(bodies2.last?["askId"] as? String, "ask-t")
        XCTAssertEqual(bodies2.last?["text"] as? String, "카나리 먼저 배포해요")
        XCTAssertEqual(bodies2.last?["answer"] as? String, "카나리 먼저 배포해요")
        XCTAssertNil(bodies2.last?["choice"])
        XCTAssertNil(bodies2.last?["sessionId"])
    }

    /// Older servers that ignore `?asks=1` and return a regular session list must not break `loadOpenAsks` or fallback synthesis.
    func testLoadOpenAsksOldServerFallback() async throws {
        let api = makeClient { req in
            let url = req.url!
            return stubJSONResponse(url, #"{"ok":true,"data":{"hosts":[],"models":[],"repos":[],"sessions":[]}}"#)
        }
        let dev = DevStore(client: { api }, cacheURL: nil)
        let s = try decodeSession("""
        {
          "id": "server/studio:legacy", "host": "server", "source": "studio", "title": "구서버 세션",
          "repoName": "ax-devstudio", "repoPath": "/r", "model": "claude:opus", "status": "running",
          "updatedAt": "2026-12-15T10:00:00.000Z", "turnCount": 2, "lastLine": "질문",
          "waiting": {"kind": "owner_ask", "id": "ask-old-1", "title": "어떤 방식으로 갈까요?", "count": 1}
        }
        """)
        dev.upsert(s)
        await dev.loadOpenAsks()

        XCTAssertEqual(dev.effectiveOpenAsks.count, 1)
        XCTAssertEqual(dev.effectiveOpenAsks.first?.id, "ask-old-1")
        XCTAssertEqual(dev.effectiveOpenAsks.first?.question, "어떤 방식으로 갈까요?")
    }

    /// `projectSetMain` sends the server payload, rolls back on server error, and `setProject` updates server + local projectId.
    func testProjectSetMainAndRollbackAndSetProject() async throws {
        let rec = AskTestRecorder()
        let api = makeClient { req in
            let url = req.url!
            let path = url.path
            let body = stubRequestBody(req) ?? [:]
            if path.hasSuffix("/projectSetMain") {
                rec.recordCall("projectSetMain", body)
                if rec.shouldFailMain() {
                    return stubJSONResponse(url, status: 400, #"{"ok":false,"error":{"code":"invalid_coordinator","message":"이 세션의 모델은 하위 세션을 지휘할 수 없어요."}}"#)
                }
                return stubJSONResponse(url, #"{"ok":true,"data":{"project":{"id":"demo-project"}}}"#)
            }
            if path.hasSuffix("/setProject") {
                rec.recordCall("setProject", body)
                return stubJSONResponse(url, #"{"ok":true,"data":{"updated":1}}"#)
            }
            if path.contains("/views/devstudio") {
                return stubJSONResponse(url, """
                {"ok":true,"data":{
                  "hosts":[{"id":"mac-node","label":"개발 맥","online":true}],
                  "models":[],
                  "repos":[],
                  "projects":[{"id":"demo-project","name":"데모 프로젝트","host":"mac-node","repos":["/r"],"primaryRepo":"/r","roles":{"coordinator":"claude:opus","ui":["claude:opus"],"backend":["claude:opus"],"review":["claude:opus"]},"orchestration":"visible","worktree":true,"mainSessionId":"mac-node/studio:s1"}],
                  "sessions":[{"id":"mac-node/studio:s1","host":"mac-node","source":"studio","title":"메인","repoName":"demo-app","repoPath":"/r","model":"claude:opus","status":"idle","updatedAt":"2026-12-15T10:00:00.000Z","turnCount":1,"lastLine":"ok","projectId":"demo-project","projectMain":true}]
                }}
                """)
            }
            return stubJSONResponse(url, #"{"ok":true,"data":{}}"#)
        }

        let dev = DevStore(client: { api }, cacheURL: nil)
        let listJSON = """
        {
          "hosts":[{"id":"mac-node","label":"개발 맥","online":true}],
          "projects":[{"id":"demo-project","name":"데모 프로젝트","host":"mac-node","repos":["/r"],"primaryRepo":"/r","roles":{"coordinator":"claude:opus","ui":["claude:opus"],"backend":["claude:opus"],"review":["claude:opus"]},"orchestration":"visible","worktree":true}],
          "sessions":[
            {"id":"mac-node/studio:s1","host":"mac-node","source":"studio","title":"후보1","repoName":"demo-app","repoPath":"/r","model":"claude:opus","status":"idle","updatedAt":"2026-12-15T10:00:00.000Z","turnCount":1,"lastLine":"ok","projectId":"demo-project"},
            {"id":"mac-node/studio:s2","host":"mac-node","source":"studio","title":"후보2","repoName":"demo-app","repoPath":"/r","model":"agy:gemini-4-neon-high","status":"idle","updatedAt":"2026-12-15T10:01:00.000Z","turnCount":1,"lastLine":"ok"}
          ]
        }
        """
        dev.apply(try AXJSON.decoder.decode(DevStudioList.self, from: Data(listJSON.utf8)), append: false)
        XCTAssertFalse(dev.isProjectMain(dev.sessions[0]))

        // Failure rolls back optimistic state
        rec.setFailMain(true)
        let failed = await dev.setProjectMain("demo-project", sessionId: "mac-node/studio:s2")
        XCTAssertFalse(failed)
        XCTAssertNil(dev.project("demo-project")?.mainSessionId)
        XCTAssertFalse(dev.isProjectMain(dev.sessions[1]))

        // Success sets mainSessionId and sends exact payload
        rec.setFailMain(false)
        let ok = await dev.setProjectMain("demo-project", sessionId: "mac-node/studio:s1")
        XCTAssertTrue(ok)
        XCTAssertEqual(dev.project("demo-project")?.mainSessionId, "mac-node/studio:s1")
        XCTAssertTrue(dev.isProjectMain(dev.sessions[0]))
        let calls1 = rec.snapshotCalls()
        let lastMainCall = try XCTUnwrap(calls1.last(where: { $0.0 == "projectSetMain" }))
        XCTAssertEqual(lastMainCall.1["projectId"] as? String, "demo-project")
        XCTAssertEqual(lastMainCall.1["sessionId"] as? String, "mac-node/studio:s1")

        // setProject sends sessionIds + projectId
        let moved = await dev.setProject(["mac-node/studio:s2"], projectId: "demo-project")
        XCTAssertTrue(moved)
        let calls2 = rec.snapshotCalls()
        let setProjCall = try XCTUnwrap(calls2.last(where: { $0.0 == "setProject" }))
        XCTAssertEqual(setProjCall.1["projectId"] as? String, "demo-project")
        XCTAssertEqual(setProjCall.1["sessionIds"] as? [String], ["mac-node/studio:s2"])
    }

    // MARK: - Ghost "사용자 답이 필요해요" cards (PR #66 review)

    private func pendingAskJSON(_ id: String, session: String, host: String) -> String {
        #"{"id":"\#(id)","question":"질문 \#(id)","state":"pending","sessionId":"\#(session)","host":"\#(host)","at":"2026-12-15T10:00:00.000Z"}"#
    }

    private func sessionJSON(_ id: String, host: String, latestAsk: String?, ownerAsks: [String] = [], waitingAskId: String? = nil) -> String {
        let waiting = waitingAskId.map { #"{"kind":"owner_ask","id":"\#($0)","title":"어떻게 할까요?","count":1}"# } ?? "null"
        return """
        {
          "id": "\(id)", "host": "\(host)", "source": "studio", "title": "세션 \(id)",
          "repoName": "demo-app", "repoPath": "/r", "model": "claude:opus", "status": "running",
          "updatedAt": "2026-12-15T10:00:00.000Z", "turnCount": 1, "lastLine": "질문 대기",
          "openAsks": \(latestAsk == nil ? "null" : "1"),
          "latestAsk": \(latestAsk ?? "null"),
          "waiting": \(waiting),
          "ownerAsks": [\(ownerAsks.joined(separator: ","))],
          "turns": [{"id": "\(id)-t1", "role": "assistant", "text": "물어볼게요", "at": "2026-12-15T10:00:00.000Z", "status": "done"}]
        }
        """
    }

    /// (a) A summary repeating the same pending `latestAsk` b while `?asks=1` is in flight must not protect b,
    /// but a brand-new SSE `owner_ask` c arriving mid-flight still wins the race.
    func testInFlightAsksEmptyExpiresRepeatedSummaryAskButKeepsNewSSEAsk() async throws {
        let stub = GhostAsksStub()
        let box = OwnerAskClientBox()
        let dev = DevStore(client: { box.api }, cacheURL: nil)
        let sid = "mac-node/studio:ghost-b"
        let s = try decodeSession(sessionJSON(sid, host: "mac-node", latestAsk: pendingAskJSON("ask-b", session: sid, host: "mac-node")))
        dev.upsert(s)
        dev.details[sid] = s
        XCTAssertEqual(dev.effectiveOpenAsks.map(\.id), ["ask-b"])
        box.api = makeClient { req in stub.handle(req) }

        stub.asks = "[]"
        let gate = DispatchSemaphore(value: 0)
        stub.gate = gate
        let poll = Task { await dev.loadOpenAsks() }
        for _ in 0..<200 where stub.asksRequests == 0 { try await Task.sleep(nanoseconds: 10_000_000) }
        XCTAssertEqual(stub.asksRequests, 1)

        dev.upsert(s)  // heartbeat summary repeating b (unchanged → schedules no extra poll)
        let c = DevOwnerAsk(id: "ask-c", question: "새 질문", state: "pending", sessionId: sid, host: "mac-node")
        dev.apply(.ownerAsk(turnId: "\(sid)-t1", ask: c), to: sid)
        gate.signal()
        await poll.value
        stub.gate = nil

        XCTAssertEqual(stub.asksRequests, 1)
        XCTAssertEqual(dev.effectiveOpenAsks.map(\.id), ["ask-c"])
        XCTAssertEqual(dev.openAsks(for: sid).map(\.id), ["ask-c"])
        XCTAssertNotEqual(dev.latestOpenAsk(for: try XCTUnwrap(dev.sessions.first))?.id, "ask-b")
        // Further heartbeats repeating b do not resurrect it.
        dev.upsert(s)
        XCTAssertEqual(dev.effectiveOpenAsks.map(\.id), ["ask-c"])
    }

    /// (b) `loadOpenAsks(host: "mac-node")` → `[]` never hides an build-mini session's `waiting.kind == "owner_ask"` fallback.
    func testScopedEmptyAsksKeepsOtherHostWaitingOwnerAsk() async throws {
        let stub = GhostAsksStub()
        let box = OwnerAskClientBox()
        let dev = DevStore(client: { box.api }, cacheURL: nil)
        let okId = "build-mini/studio:waiting"
        dev.upsert(try decodeSession(sessionJSON(okId, host: "build-mini", latestAsk: nil, waitingAskId: "ask-w")))
        XCTAssertEqual(dev.effectiveOpenAsks.map(\.id), ["ask-w"])
        box.api = makeClient { req in stub.handle(req) }

        stub.asks = "[]"
        await dev.loadOpenAsks(host: "mac-node")

        XCTAssertEqual(dev.effectiveOpenAsks.map(\.id), ["ask-w"])
        let row = try XCTUnwrap(dev.sessions.first(where: { $0.id == okId }))
        XCTAssertEqual(dev.openAskCount(for: row), 1)
        XCTAssertEqual(dev.latestOpenAsk(for: row)?.id, "ask-w")
    }

    /// (c) After an authoritative empty `loadOpenAsks()`, a stale detail (re-fetched or injected) never
    /// resurfaces the expired ask as a pending card in `extraAsks(for:)`.
    func testExtraAsksDoesNotResurfaceExpiredAskFromStaleDetail() async throws {
        let stub = GhostAsksStub()
        let box = OwnerAskClientBox()
        let dev = DevStore(client: { box.api }, cacheURL: nil)
        let sid = "mac-node/studio:stale-detail"
        let ask = pendingAskJSON("ask-x", session: sid, host: "mac-node")
        let json = sessionJSON(sid, host: "mac-node", latestAsk: ask, ownerAsks: [ask], waitingAskId: "ask-x")
        let stale = try decodeSession(json)
        dev.upsert(stale)
        dev.details[sid] = stale
        XCTAssertEqual(dev.extraAsks(for: sid).filter(\.isPending).map(\.id), ["ask-x"])
        box.api = makeClient { req in stub.handle(req) }

        stub.asks = "[]"
        await dev.loadOpenAsks()
        XCTAssertEqual(dev.effectiveOpenAsks, [])
        XCTAssertTrue(dev.extraAsks(for: sid).allSatisfy { !$0.isPending })

        // Re-fetched through a real loader: the server summary still says pending.
        stub.detail = json
        await dev.refreshSummary(sid)
        XCTAssertTrue(dev.extraAsks(for: sid).allSatisfy { !$0.isPending }, "\(dev.extraAsks(for: sid).map(\.state))")
        XCTAssertNil(dev.details[sid]?.latestAsk)
        XCTAssertEqual(dev.effectiveOpenAsks, [])

        // Injected wholesale (bypassing loaders): still no pending extra card or top card.
        dev.details[sid] = stale
        XCTAssertTrue(dev.extraAsks(for: sid).allSatisfy { !$0.isPending })
        XCTAssertEqual(dev.effectiveOpenAsks, [])
    }
}
