import XCTest
@testable import StudioCore

/// Round 4: auto mode, the server-side message queue, the waiting Live Activity line and the instructions view.
@MainActor
final class AutoQueueTests: XCTestCase {
    let base = #""id":"studio:w","source":"studio","title":"t","repoName":"r","repoPath":"/x","model":"claude:opus","updatedAt":"2026-12-01T00:00:00.000Z","turnCount":1,"lastLine":"hi""#

    func session(_ extra: String = "") throws -> DevSession {
        try AXJSON.decoder.decode(DevSession.self, from: Data("{\(base)\(extra)}".utf8))
    }

    func testOldJSONWithoutTheNewFieldsStillDecodes() throws {
        let s = try session(#","status":"running""#)
        XCTAssertNil(s.approvalMode)
        XCTAssertNil(s.queue)
        XCTAssertFalse(s.asksEverything)
        let p = try AXJSON.decoder.decode(DevPermission.self, from: Data(#"{"id":"p","tool":"Bash","title":"ls","kind":"execute","state":"pending"}"#.utf8))
        XCTAssertNil(p.auto)
        XCTAssertNil(p.reason)
        XCTAssertFalse(p.isAuto)
        XCTAssertEqual(s.activityStatus.status, "running")
        XCTAssertNil(s.activityStatus.waitingLine)
    }

    func testNewFieldsDecode() throws {
        let s = try session(#","status":"running","approvalMode":"ask","waiting":{"kind":"proposal","id":"pr1","title":"환불 웹훅 따로 하기","count":2},"queue":[{"id":"q1","text":"다음 할 일","images":["a"],"targets":["codex:x"],"mode":"each","at":"2026-12-03T00:00:00.000Z"},{"id":"q2","text":"그다음"}]"#)
        XCTAssertTrue(s.asksEverything)
        XCTAssertEqual(s.queue?.map(\.id), ["q1", "q2"])
        XCTAssertEqual(s.queue?.first?.targets, ["codex:x"])
        XCTAssertNotNil(s.queue?.first?.at)
        XCTAssertEqual(s.activityStatus.status, "waiting")
        XCTAssertEqual(s.activityStatus.waitingLine, "하위 세션 제안: 환불 웹훅 따로 하기 외 1건")
        let p = try AXJSON.decoder.decode(DevPermission.self, from: Data(#"{"id":"p","tool":"Bash","title":"ls","kind":"execute","state":"allowed","auto":true,"reason":"r"}"#.utf8))
        XCTAssertTrue(p.isAuto)
        XCTAssertEqual(p.reason, "r")
    }

    func testWaitingLineIsShort() {
        let w = DevWaiting(kind: "permission", id: "p", title: String(repeating: "가", count: 100))
        XCTAssertEqual(w.shortLine.count, 60)
        XCTAssertTrue(w.shortLine.hasSuffix("…"))
    }

    func testQueueEventReplacesTheQueue() throws {
        let dev = DevStore(client: { nil })
        var s = try session(#","status":"running","queue":[{"id":"old","text":"x"}]"#)
        s.turns = []
        dev.details[s.id] = s
        let ev = DevStreamEvent.parse(SSEMessage(event: "queue", id: "3", data: #"{"sessionId":"studio:w","queue":[{"id":"q9","text":"새 메시지","at":"2026-12-03T00:00:00Z"}]}"#))
        guard let ev else { return XCTFail("queue event did not parse") }
        dev.apply(ev, to: s.id)
        XCTAssertEqual(dev.details[s.id]?.queue?.map(\.text), ["새 메시지"])
        dev.apply(DevStreamEvent.parse(SSEMessage(event: "queue", id: "4", data: #"{"sessionId":"studio:w","queue":[]}"#))!, to: s.id)
        XCTAssertNil(dev.details[s.id]?.queue)
    }

    /// Sending while the agent runs shows the message in the queue, not as a turn (no server: it is dropped again).
    func testSendWhileRunningQueuesLocally() async throws {
        let dev = DevStore(client: { nil })
        var s = try session(#","status":"running""#)
        s.turns = [DevTurn(id: "a1", role: "assistant", text: "", status: "running")]
        dev.details[s.id] = s
        await dev.send(s.id, prompt: "다음", targets: [], mode: "each", images: [])
        XCTAssertEqual(dev.details[s.id]?.turns?.count, 1, "no owner turn while the agent works")
        XCTAssertNil(dev.details[s.id]?.queue, "the failed send leaves no local queue item")
        dev.close(s.id)
    }

    func testAnsweredPermissionClearsWaiting() throws {
        let dev = DevStore(client: { nil })
        var s = try session(#","status":"running","waiting":{"kind":"permission","id":"p-1","title":"git push","count":1}"#)
        s.turns = [DevTurn(id: "a1", role: "assistant", text: "", status: "running")]
        let list = try AXJSON.decoder.decode(DevStudioList.self, from: Data((#"{"sessions":[{"# + base + #","status":"running","waiting":{"kind":"permission","id":"p-1","title":"git push","count":1}}]}"#).utf8))
        dev.apply(list, append: false)
        dev.details[s.id] = s
        var published = 0
        dev.onSessionsChanged = { _ in published += 1 }
        dev.apply(DevStreamEvent.parse(SSEMessage(event: "permission", id: "5", data: #"{"turnId":"a1","permission":{"id":"p-1","tool":"Bash","title":"git push","kind":"execute","state":"allowed"}}"#))!, to: s.id)
        XCTAssertNil(dev.sessions.first?.waiting)
        XCTAssertEqual(published, 1, "the Live Activity hears that the wait ended")
    }

    func testInstructionsDecodeAndGroup() throws {
        let json = #"{"cwd":"/x","files":[{"vendor":"all","scope":"harness","label":"AX 하네스 지침","path":"","content":"h"},{"vendor":"codex","scope":"user","label":"AGENTS.md","path":"/u/AGENTS.md","content":"c","truncated":true},{"vendor":"claude","scope":"project","label":"CLAUDE.md","path":"/x/CLAUDE.md","content":"a"}],"notes":["n"]}"#
        let i = try AXJSON.decoder.decode(DevInstructions.self, from: Data(json.utf8))
        XCTAssertEqual(i.groups.map(\.title), ["Claude", "Codex", "AX 하네스"])
        XCTAssertEqual(i.files.first { $0.vendor == "codex" }?.truncated, true)
        XCTAssertEqual(i.notes, ["n"])
        let empty = try AXJSON.decoder.decode(DevInstructions.self, from: Data("{}".utf8))
        XCTAssertTrue(empty.files.isEmpty)
    }
}
