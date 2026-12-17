import XCTest
@testable import StudioCore

final class DevTurnPartsTests: XCTestCase {
    func decodeTurn(_ json: String) throws -> DevTurn {
        try AXJSON.decoder.decode(DevTurn.self, from: Data(json.utf8))
    }

    func testTextAndToolsInterleaveByTextAt() throws {
        // "먼저 볼게요." is 7 UTF-16 units; the two reads start there, the edit after the second sentence
        let t = try decodeTurn(#"""
        {"id":"a","role":"assistant","text":"먼저 볼게요.\n\n고칠게요.\n\n끝!","at":"2026-12-04T00:00:00Z",
         "tools":[{"id":"1","name":"Read","summary":"a","status":"done","textAt":7},
                  {"id":"2","name":"Read","summary":"b","status":"done","textAt":7},
                  {"id":"3","name":"Edit","summary":"c","status":"done","textAt":15,"diff":"@@ a\n-x\n+y"}]}
        """#)
        let parts = try XCTUnwrap(t.parts)
        XCTAssertEqual(parts.count, 5)
        guard case .text(let a, _) = parts[0], case .tools(let reads) = parts[1], case .text(let b, _) = parts[2],
              case .tools(let edits) = parts[3], case .text(let c, _) = parts[4] else { return XCTFail("order \(parts)") }
        XCTAssertEqual(a, "먼저 볼게요.")
        XCTAssertEqual(reads.map(\.id), ["1", "2"])
        XCTAssertEqual(b, "고칠게요.")
        XCTAssertEqual(edits.first?.diff, "@@ a\n-x\n+y")
        XCTAssertTrue(edits.first?.isEdit == true)
        XCTAssertEqual(c, "끝!")
    }

    func testNoPositionsMeansOldLayout() throws {
        let t = try decodeTurn(#"{"id":"a","role":"assistant","text":"x","at":"2026-12-04T00:00:00Z","tools":[{"id":"1","name":"Read","summary":"a","status":"done"}]}"#)
        XCTAssertNil(t.parts)
    }

    func testOutOfRangeOffsetsAreClamped() throws {
        let t = try decodeTurn(#"{"id":"a","role":"assistant","text":"짧음","at":"2026-12-04T00:00:00Z","tools":[{"id":"1","name":"Bash","summary":"ls","status":"done","textAt":999}]}"#)
        let parts = try XCTUnwrap(t.parts)
        XCTAssertEqual(parts.count, 2)
        if case .text(let s, _) = parts[0] { XCTAssertEqual(s, "짧음") } else { XCTFail() }
    }

    func testContextFillAndDesktopCopy() throws {
        let s = try AXJSON.decoder.decode(DevSession.self, from: Data(#"""
        {"id":"claude:x","source":"claude-code","turns":[{"id":"a","role":"assistant","text":"x","at":"2026-12-04T00:00:00Z","usage":{"contextTokens":150000,"contextWindow":200000}}]}
        """#.utf8))
        XCTAssertEqual(s.contextFill?.used, 150000)
        XCTAssertEqual(s.contextFill?.window, 200000)
        XCTAssertTrue(s.willCopyDesktop)
        var copy = s; copy.copyOf = "claude-desktop"
        XCTAssertFalse(copy.willCopyDesktop)
    }

    func testRemoteControlLinkOnlyForClaudeSessionLinks() throws {
        func session(_ url: String) throws -> DevSession {
            try AXJSON.decoder.decode(DevSession.self, from: Data(#"{"id":"claude:x","source":"claude-code","remoteUrl":"\#(url)"}"#.utf8))
        }
        XCTAssertEqual(try session("https://claude.ai/code/session_01UpZoA6ovDUttrkNgu6NgbF").remoteControlURL?.absoluteString,
                       "https://claude.ai/code/session_01UpZoA6ovDUttrkNgu6NgbF")
        XCTAssertNil(try session("https://evil.example/code/session_01Up").remoteControlURL)
        XCTAssertNil(try session("javascript:alert(1)").remoteControlURL)
        let none = try AXJSON.decoder.decode(DevSession.self, from: Data(#"{"id":"claude:x","source":"claude-code"}"#.utf8))
        XCTAssertNil(none.remoteControlURL)
    }

    func testOffsetInsideAnEmojiNeverDropsText() throws {
        // "👍🏽" is 4 UTF-16 units; an offset of 2 lands inside it and snaps to the next whole character
        let t = try decodeTurn(#"{"id":"a","role":"assistant","text":"👍🏽 좋아요","at":"2026-12-04T00:00:00Z","tools":[{"id":"1","name":"Read","summary":"a","status":"done","textAt":2}]}"#)
        let parts = try XCTUnwrap(t.parts)
        let texts = parts.compactMap { if case .text(let s, _) = $0 { return s } else { return nil } }
        XCTAssertEqual(texts.joined(separator: "|"), "👍🏽|좋아요")
    }

    func testContextFillIgnoresTurnsBeforeANewConversation() throws {
        let s = try AXJSON.decoder.decode(DevSession.self, from: Data(#"""
        {"id":"claude:x","source":"claude-code","clearedAt":"2026-12-04T01:00:00Z","turns":[{"id":"a","role":"assistant","text":"x","at":"2026-12-04T00:00:00Z","usage":{"contextTokens":190000,"contextWindow":200000}}]}
        """#.utf8))
        XCTAssertNil(s.contextFill)
        XCTAssertFalse(s.willCopyDesktop)
    }
}
