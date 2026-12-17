import XCTest
@testable import StudioCore

/// Sending or refreshing must never empty or shorten the chat on screen: that is what threw the list to the top.
@MainActor
final class DevChatScrollMergeTests: XCTestCase {
    func session(_ turns: [String]?, extra: String = "") throws -> DevSession {
        let t = turns.map { ids in
            ",\"turns\":[" + ids.map { #"{"id":"\#($0)","role":"\#($0.hasPrefix("u") || $0.hasPrefix("local-") ? "user" : "assistant")","text":"\#($0)","at":"2026-12-09T09:00:00Z"}"# }.joined(separator: ",") + "]"
        } ?? ""
        let json = #"{"id":"mac-node/claude:1","source":"claude-code","updatedAt":"2026-12-09T10:00:00Z"\#(t)\#(extra)}"#
        return try AXJSON.decoder.decode(DevSession.self, from: Data(json.utf8))
    }

    func testSendAnsweredWithoutTurnsKeepsTheChat() throws {
        let store = DevStore(client: { nil })
        let old = try session(["a1", "u1", "a2", "local-x"], extra: #","hasMore":true,"firstIndex":30"#)
        let server = try session(nil, extra: #","status":"running""#)
        let merged = store.mergedAfterSend(old: old, server: server, localId: "local-x")
        XCTAssertEqual(merged.turns?.map(\.id), ["a1", "u1", "a2", "local-x"])
        XCTAssertEqual(merged.status, "running")
        XCTAssertEqual(merged.hasMore, true)
        XCTAssertEqual(merged.firstIndex, 30)
    }

    func testRefreshKeepsOlderPagesAboveTheNewPage() throws {
        let old = try session(["a0", "u0", "a1", "u1", "a2"], extra: #","hasMore":false,"firstIndex":0"#)
        let page = try session(["a1", "u1", "a2", "u2", "a3"], extra: #","hasMore":true,"firstIndex":2"#)
        let merged = DevStore.keepingEarlierPages(old: old, page: page)
        XCTAssertEqual(merged.turns?.map(\.id), ["a0", "u0", "a1", "u1", "a2", "u2", "a3"])
        XCTAssertEqual(merged.hasMore, false)
        XCTAssertEqual(merged.firstIndex, 0)
    }

    func testRefreshWithAGapTakesThePage() throws {
        let old = try session(["a0", "u0"])
        let page = try session(["a5", "u5"], extra: #","hasMore":true"#)
        let merged = DevStore.keepingEarlierPages(old: old, page: page)
        XCTAssertEqual(merged.turns?.map(\.id), ["a5", "u5"])
        XCTAssertEqual(merged.hasMore, true)
    }

    func testRefreshDropsLocalBubblesAbove() throws {
        let old = try session(["a0", "local-q", "a1"])
        let page = try session(["a1", "u1"])
        XCTAssertEqual(DevStore.keepingEarlierPages(old: old, page: page).turns?.map(\.id), ["a0", "a1", "u1"])
    }

    func testRowEquality() throws {
        let t = try session(["a1"]).turns![0]
        XCTAssertEqual(t, t)
    }
}
