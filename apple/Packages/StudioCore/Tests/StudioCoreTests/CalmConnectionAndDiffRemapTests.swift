import Foundation
import XCTest
@testable import StudioCore

final class CalmConnectionAndDiffRemapTests: XCTestCase {
    // MARK: - CalmConnectionStateMachine

    func testTransientDisconnectSuppressesForFiveSecondsThenReveals() {
        let t0 = Date(timeIntervalSince1970: 1_000)
        var sm = CalmConnectionStateMachine()

        XCTAssertEqual(sm.update(.healthy, at: t0), .hidden)
        XCTAssertTrue(sm.hasBeenHealthy)

        // Transient disconnect starts at t0 + 1
        XCTAssertEqual(sm.update(.transient("다시 연결하는 중"), at: t0 + 1), .hidden)
        XCTAssertEqual(sm.nextTransitionDate(after: t0 + 1), t0 + 6)

        // Still hidden at 4.9s elapsed
        XCTAssertEqual(sm.evaluate(at: t0 + 5.9), .hidden)

        // Reveals at exactly 5.0s elapsed
        XCTAssertEqual(sm.evaluate(at: t0 + 6.0), .reconnecting("다시 연결하는 중"))
        XCTAssertTrue(sm.displayState.isVisible)
        XCTAssertNil(sm.nextTransitionDate(after: t0 + 6.0))
    }

    func testBackgroundDoesNotBurnFiveSecondRevealWindow() {
        let t0 = Date(timeIntervalSince1970: 2_000)
        var sm = CalmConnectionStateMachine()

        sm.update(.healthy, at: t0)
        sm.update(.transient("연결 확인 중"), at: t0 + 1)

        // 2s of foreground time elapsed -> move to background
        XCTAssertEqual(sm.setForeground(false, at: t0 + 3), .hidden)
        XCTAssertNil(sm.nextTransitionDate(after: t0 + 3))

        // Spend 120 seconds in background: reveal window must NOT burn
        XCTAssertEqual(sm.evaluate(at: t0 + 123), .hidden)

        // Return to foreground at t0 + 123: 3s of reveal window still remains
        XCTAssertEqual(sm.setForeground(true, at: t0 + 123), .hidden)
        XCTAssertEqual(sm.nextTransitionDate(after: t0 + 123), t0 + 126)

        // Still hidden after 2.9s back in foreground (4.9s total foreground)
        XCTAssertEqual(sm.evaluate(at: t0 + 125.9), .hidden)

        // Reveals at 3.0s back in foreground (5.0s total foreground)
        XCTAssertEqual(sm.evaluate(at: t0 + 126.0), .reconnecting("연결 확인 중"))
    }

    func testMinVisibleHoldTwoSecondsPreventsFlicker() {
        let t0 = Date(timeIntervalSince1970: 3_000)
        var sm = CalmConnectionStateMachine()

        sm.update(.healthy, at: t0)
        sm.update(.transient("재연결 중"), at: t0)
        XCTAssertEqual(sm.evaluate(at: t0 + 5.0), .reconnecting("재연결 중"))

        // Reconnects 0.2s after banner became visible: must hold until visibleSince + 2.0s (t0 + 7.0)
        XCTAssertEqual(sm.update(.healthy, at: t0 + 5.2), .reconnecting("재연결 중"))
        XCTAssertEqual(sm.nextTransitionDate(after: t0 + 5.2), t0 + 7.0)

        // Still visible at t0 + 6.9 (even though healthyHold of 1.0s already elapsed at t0 + 6.2)
        XCTAssertEqual(sm.evaluate(at: t0 + 6.9), .reconnecting("재연결 중"))

        // Dismisses at t0 + 7.0
        XCTAssertEqual(sm.evaluate(at: t0 + 7.0), .hidden)
    }

    func testHealthyHoldOneSecondAfterLongDisconnect() {
        let t0 = Date(timeIntervalSince1970: 4_000)
        var sm = CalmConnectionStateMachine()

        sm.update(.healthy, at: t0)
        sm.update(.transient("재연결 중"), at: t0)
        XCTAssertEqual(sm.evaluate(at: t0 + 5.0), .reconnecting("재연결 중"))

        // Banner has already been visible for 5s (> minVisible 2s), then reconnects at t0 + 10.0
        XCTAssertEqual(sm.update(.healthy, at: t0 + 10.0), .reconnecting("재연결 중"))
        XCTAssertEqual(sm.nextTransitionDate(after: t0 + 10.0), t0 + 11.0)

        // Held during 1.0s healthyHold window
        XCTAssertEqual(sm.evaluate(at: t0 + 10.9), .reconnecting("재연결 중"))

        // If connection flaps back to transient before healthyHold completes, stays visible without flicker
        XCTAssertEqual(sm.update(.transient("재연결 중"), at: t0 + 10.95), .reconnecting("재연결 중"))

        // Reconnects again at t0 + 12.0 and stays healthy for 1.0s -> hides at t0 + 13.0
        XCTAssertEqual(sm.update(.healthy, at: t0 + 12.0), .reconnecting("재연결 중"))
        XCTAssertEqual(sm.evaluate(at: t0 + 12.9), .reconnecting("재연결 중"))
        XCTAssertEqual(sm.evaluate(at: t0 + 13.0), .hidden)
    }

    func testImmediateAuthPairingAndManualDisconnectSurfaceWithoutDelay() {
        let t0 = Date(timeIntervalSince1970: 5_000)
        var sm = CalmConnectionStateMachine()
        sm.update(.healthy, at: t0)

        // Auth failure surfaces immediately (0s delay)
        let auth = sm.update(.authFailed("인증이 만료됐어요"), at: t0 + 1)
        XCTAssertEqual(auth, .immediate(.authFailed, "인증이 만료됐어요"))
        XCTAssertTrue(auth.isVisible)
        XCTAssertTrue(auth.requiresAction)

        // Pairing required surfaces immediately even when backgrounded
        var bg = CalmConnectionStateMachine(initiallyForeground: false)
        let pair = bg.update(.pairingRequired("다시 연결해 주세요"), at: t0)
        XCTAssertEqual(pair, .immediate(.pairingRequired, "다시 연결해 주세요"))

        // Manual disconnect surfaces immediately
        var manual = CalmConnectionStateMachine()
        manual.update(.healthy, at: t0)
        let disc = manual.update(.manualDisconnect("연결을 끊었어요"), at: t0 + 2)
        XCTAssertEqual(disc, .immediate(.manualDisconnect, "연결을 끊었어요"))

        // RawState.from maps ConnectionState auth errors and transient states properly
        XCTAssertEqual(
            CalmConnectionStateMachine.RawState.from(.offline("연결이 해제됐어요. 다시 연결해 주세요.")),
            .authFailed("연결이 해제됐어요. 다시 연결해 주세요.")
        )
        XCTAssertEqual(
            CalmConnectionStateMachine.RawState.from(.reconnecting("네트워크 대기")),
            .transient("다시 연결하는 중")
        )
        XCTAssertEqual(
            CalmConnectionStateMachine.RawState.from(.unpaired),
            .pairingRequired("연결 안 됨")
        )
    }

    // MARK: - DiffDraftRemapper

    func testRemapRangeInsertAboveShiftsRangeDown() {
        let old = ["a", "b", "c", "d"]
        let new = ["x1", "x2", "x3", "a", "b", "c", "d"]
        let range = DiffLineRange(startLine: 2, endLine: 3, side: .new) // "b", "c"

        let remapped = DiffDraftRemapper.remapRange(oldLines: old, newLines: new, range: range)
        XCTAssertEqual(remapped, DiffLineRange(startLine: 5, endLine: 6, side: .new))
        XCTAssertEqual(Array(new[4...5]), ["b", "c"])
    }

    func testRemapRangeDeleteAboveShiftsRangeUp() {
        let old = ["x1", "x2", "a", "b", "c", "d"]
        let new = ["a", "b", "c", "d"]
        let range = DiffLineRange(startLine: 4, endLine: 5, side: .new) // "b", "c"

        let remapped = DiffDraftRemapper.remapRange(oldLines: old, newLines: new, range: range)
        XCTAssertEqual(remapped, DiffLineRange(startLine: 2, endLine: 3, side: .new))
        XCTAssertEqual(Array(new[1...2]), ["b", "c"])
    }

    func testRemapRangeSuffixEditsPreservePrefixRangeUnchanged() {
        let old = ["a", "b", "c", "d"]
        let new = ["a", "b", "C1", "C2", "C3", "D"]
        let range = DiffLineRange(startLine: 1, endLine: 2, side: .new) // "a", "b"

        let remapped = DiffDraftRemapper.remapRange(oldLines: old, newLines: new, range: range)
        XCTAssertEqual(remapped, DiffLineRange(startLine: 1, endLine: 2, side: .new))
        XCTAssertEqual(Array(new[0...1]), ["a", "b"])
    }

    func testRemapRangeEditInsidePreservesAndAdaptsRange() {
        // Edit expands inside the selected range
        let old1 = ["a", "b", "c", "d", "e"]
        let new1 = ["a", "b", "C1", "C2", "C3", "d", "e"]
        let range1 = DiffLineRange(startLine: 2, endLine: 4, side: .new) // "b", "c", "d"
        XCTAssertEqual(
            DiffDraftRemapper.remapRange(oldLines: old1, newLines: new1, range: range1),
            DiffLineRange(startLine: 2, endLine: 6, side: .new)
        )

        // Single commented line replaced with two lines
        let old2 = ["a", "b", "c"]
        let new2 = ["a", "B1", "B2", "c"]
        let range2 = DiffLineRange(startLine: 2, endLine: 2, side: .new)
        XCTAssertEqual(
            DiffDraftRemapper.remapRange(oldLines: old2, newLines: new2, range: range2),
            DiffLineRange(startLine: 2, endLine: 3, side: .new)
        )

        // Purely deleted commented range returns nil
        let old3 = ["a", "b", "c", "d"]
        let new3 = ["a", "d"]
        let range3 = DiffLineRange(startLine: 2, endLine: 3, side: .new)
        XCTAssertNil(DiffDraftRemapper.remapRange(oldLines: old3, newLines: new3, range: range3))
    }

    func testRemapRangeAcrossParsedDiffFilesTracksShiftedHunkLines() {
        let oldPatch = """
        --- a/Foo.swift
        +++ b/Foo.swift
        @@ -10,4 +10,5 @@
         let a = 1
        +let b = 2
         let c = 3
         let d = 4
        """
        let newPatch = """
        --- a/Foo.swift
        +++ b/Foo.swift
        @@ -15,4 +15,6 @@
         let a = 1
        +let inserted = 0
        +let b = 2
         let c = 3
         let d = 4
        """
        let oldFile = UnifiedDiffParser.parse(oldPatch)[0]
        let newFile = UnifiedDiffParser.parse(newPatch)[0]

        // User was drafting a comment on lines 11...12 ("let b = 2", "let c = 3")
        let result = DiffDraftRemapper.remapRange(
            oldFile: oldFile,
            newFile: newFile,
            range: DiffLineRange(startLine: 11, endLine: 12, side: .new)
        )
        XCTAssertEqual(result?.range, DiffLineRange(startLine: 17, endLine: 18, side: .new))
        XCTAssertEqual(result?.hunkId, 0)
    }
}
