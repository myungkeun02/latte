import XCTest
@testable import StudioCore

/// An open session follows the newer state the list or a refresh brings, keeping its loaded turns.
@MainActor
final class DevMergeSummaryTests: XCTestCase {
    func session(_ extra: String) throws -> DevSession {
        let json = #"{"id":"mac-node/claude:1","source":"claude-code","updatedAt":"2026-12-09T10:00:00Z"\#(extra)}"#
        return try AXJSON.decoder.decode(DevSession.self, from: Data(json.utf8))
    }

    func testMergeKeepsTurnsAndTakesState() throws {
        let store = DevStore(client: { nil })
        var open = try session(#","status":"idle","lastTurnStatus":"error","turns":[{"id":"t1","role":"user","text":"x","at":"2026-12-09T09:00:00Z"}]"#)
        XCTAssertEqual(open.turns?.count, 1)
        store.details[open.id] = open
        // a list row without the outcome leaves it alone, but takes the status
        store.mergeSummary(try session(#","status":"running""#), full: false)
        open = store.details[open.id]!
        XCTAssertEqual(open.status, "running")
        XCTAssertEqual(open.lastTurnStatus, "error")
        XCTAssertEqual(open.turns?.count, 1)
        // the detail's own summary is authoritative: no outcome = not failed
        store.mergeSummary(try session(#","status":"running""#), full: true)
        XCTAssertNil(store.details[open.id]!.lastTurnStatus)
        XCTAssertEqual(store.details[open.id]!.turns?.count, 1)
    }
}
