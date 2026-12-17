import XCTest
@testable import StudioCore

final class DevPhaseTests: XCTestCase {
    func session(_ extra: String, updated: Date = .now.addingTimeInterval(-3600)) throws -> DevSession {
        let at = ISO8601DateFormatter().string(from: updated)
        let json = #"{"id":"mac-node/claude:1","updatedAt":"\#(at)"\#(extra)}"#
        return try AXJSON.decoder.decode(DevSession.self, from: Data(json.utf8))
    }

    func testPhases() throws {
        XCTAssertEqual(try session(#","source":"studio","status":"running""#).phase(), .working)
        XCTAssertEqual(try session(#","source":"studio","status":"running","waiting":{"kind":"permission","id":"p","title":"rm","count":1}"#).phase(), .needsYou)
        XCTAssertEqual(try session(#","source":"studio","status":"idle","lastTurnStatus":"error""#).phase(), .failed)
        XCTAssertEqual(try session(#","source":"studio","status":"idle""#).phase(), .idle)
        // desktop apps run in their own app: shown as working there, never stopped from here
        let desk = try session(#","source":"claude-code","status":"running""#)
        XCTAssertEqual(desk.phase(), .working)
        XCTAssertEqual(desk.phaseLabel(), "데스크톱에서 작업 중")
        XCTAssertFalse(desk.canStop)
        XCTAssertTrue(try session(#","source":"studio","status":"running""#).canStop)
    }

    func testBackgroundTasks() throws {
        let s = try session(#","source":"studio","status":"idle","backgroundTasks":2"#)
        XCTAssertEqual(s.phase(), .waitingOnWork)
        XCTAssertEqual(s.phaseLabel(), "백그라운드 작업 2개 진행 중")
        XCTAssertTrue(s.phase().isLive)
        XCTAssertEqual(try session(#","source":"studio","status":"idle","backgroundTasks":0"#).phase(), .idle)
        // a turn running on top of background jobs is just working
        XCTAssertEqual(try session(#","source":"studio","status":"running","backgroundTasks":1"#).phase(), .working)
    }

    func testSelfTurnFlagIsOptional() throws {
        let d = AXJSON.decoder
        XCTAssertEqual(try d.decode(DevTurn.self, from: Data(#"{"id":"t","role":"assistant","text":"x","self":true}"#.utf8)).selfStarted, true)
        XCTAssertEqual(try d.decode(DevTurn.self, from: Data(#"{"id":"t","role":"user","text":"x","agentStarted":true}"#.utf8)).selfStarted, true)
        XCTAssertNil(try d.decode(DevTurn.self, from: Data(#"{"id":"t","role":"assistant","text":"x"}"#.utf8)).selfStarted)
        XCTAssertNil(try d.decode(DevTurn.self, from: Data(#"{"id":"t","role":"assistant","text":"x","self":"yes"}"#.utf8)).selfStarted)
    }

    func testSubagentHandBackLine() throws {
        let s = try session(#","lastLine":"<agent-message from=\"ad22\"> [Subagent hand-back] The text below is""#)
        XCTAssertEqual(s.displayLine, "하위 에이전트 결과를 받았어요")
    }
}
