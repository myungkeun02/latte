import XCTest
@testable import StudioCore

final class ScreenStatesTests: XCTestCase {
    // MARK: SearchListPhase (문서 검색: "없어요"는 화면의 검색어에 대한 답일 때만)

    func testSearchPhaseIdleWithoutQuery() {
        XCTAssertEqual(SearchListPhase.of(query: "", answeredQuery: nil, resultCount: 0), .idle)
        XCTAssertEqual(SearchListPhase.of(query: "   ", answeredQuery: "회의", resultCount: 3), .idle, "whitespace is no query")
    }

    func testSearchPhaseSearchingWhileTypingOrBeforeFirstAnswer() {
        XCTAssertEqual(SearchListPhase.of(query: "회", answeredQuery: nil, resultCount: 0), .searching,
                       "debounce window: no answer yet must not read as 'nothing found'")
        XCTAssertEqual(SearchListPhase.of(query: "회의록", answeredQuery: "회의", resultCount: 0), .searching,
                       "an empty answer for the previous query is not this query's answer")
        XCTAssertEqual(SearchListPhase.of(query: "회의록", answeredQuery: "회의", resultCount: 5), .searching)
    }

    func testSearchPhaseEmptyAndResultsForTheQueryOnScreen() {
        XCTAssertEqual(SearchListPhase.of(query: "회의", answeredQuery: "회의", resultCount: 0), .empty)
        XCTAssertEqual(SearchListPhase.of(query: "회의", answeredQuery: "회의", resultCount: 2), .results)
        XCTAssertEqual(SearchListPhase.of(query: "회의 ", answeredQuery: "회의", resultCount: 2), .results, "a trailing space is the same search")
    }

    // MARK: DocMarkdown.dropRepeatedTitle

    func testDropsTheLeadingTitleHeading() {
        XCTAssertEqual(DocMarkdown.dropRepeatedTitle("# 운영 개요\n본문", title: "운영 개요"), "본문")
        XCTAssertEqual(DocMarkdown.dropRepeatedTitle("\n\n# 운영 개요  \n본문", title: "운영 개요"), "본문", "leading blank lines and trailing spaces")
        XCTAssertEqual(DocMarkdown.dropRepeatedTitle("# 운영 개요\r\n본문", title: "운영 개요"), "본문", "CRLF docs")
    }

    func testHeadingOnlyDocDoesNotRepeatTheTitle() {
        XCTAssertEqual(DocMarkdown.dropRepeatedTitle("# 운영 개요", title: "운영 개요"), "")
        XCTAssertEqual(DocMarkdown.dropRepeatedTitle("# 운영 개요\n", title: "운영 개요"), "")
    }

    func testKeepsOtherHeadings() {
        let md = "# 다른 제목\n본문"
        XCTAssertEqual(DocMarkdown.dropRepeatedTitle(md, title: "운영 개요"), md)
        XCTAssertEqual(DocMarkdown.dropRepeatedTitle("## 운영 개요\n본문", title: "운영 개요"), "## 운영 개요\n본문", "only the H1 repeats the title")
        XCTAssertEqual(DocMarkdown.dropRepeatedTitle("본문만", title: "운영 개요"), "본문만")
        XCTAssertEqual(DocMarkdown.dropRepeatedTitle("# \n본문", title: ""), "# \n본문", "an empty title never matches")
    }

    // MARK: SearchListPhase — whitespace and stale rows

    func testWhitespaceOnlyQueryStaysIdleEvenWithOldAnswers() {
        for q in [" ", "\t", "  \n "] {
            let phase = SearchListPhase.of(query: q, answeredQuery: nil, resultCount: 0)
            XCTAssertEqual(phase, .idle, "'\(q)' is no search: the normal list (and its retry) stays")
            XCTAssertFalse(phase.showsResults)
        }
    }

    func testStaleResultsAreNotPickableWhileSearching() {
        // "회의" answered with 3 rows, then the user typed "회의록": those 3 rows are not this query's answer
        let phase = SearchListPhase.of(query: "회의록", answeredQuery: "회의", resultCount: 3)
        XCTAssertEqual(phase, .searching)
        XCTAssertFalse(phase.showsResults)
        XCTAssertTrue(SearchListPhase.of(query: "회의록", answeredQuery: "회의록", resultCount: 3).showsResults)
        XCTAssertFalse(SearchListPhase.of(query: "회의록", answeredQuery: "회의록", resultCount: 0).showsResults)
    }

    // MARK: RequestGate (메일: 늦게 온 A 응답이 지금 보는 B를 덮지 않음)

    func testDelayedAnswerForMailADoesNotOverwriteCurrentMailB() {
        var gate = RequestGate<String>()
        // A's draft was saved: its reload starts…
        let reloadA = gate.begin("A")
        // …the user opens B from 같은 대화 before it lands, and B's load starts
        let loadB = gate.begin("B")
        // B answers first and is applied
        XCTAssertTrue(gate.accepts(loadB, current: "B"))
        // A's late answer (success or failure) must be dropped: B's body and reply target stay
        XCTAssertFalse(gate.accepts(reloadA, current: "B"))
        XCTAssertFalse(gate.accepts(reloadA, current: "A"), "even back on A, a newer request superseded it")
    }

    func testOlderReloadOfTheSameMailIsDroppedForTheNewerOne() {
        var gate = RequestGate<String>()
        let first = gate.begin("A")
        let second = gate.begin("A")  // pull-to-refresh while the first was in flight
        XCTAssertFalse(gate.accepts(first, current: "A"))
        XCTAssertTrue(gate.accepts(second, current: "A"))
    }

    func testAnswerForAnotherSelectionIsDroppedEvenIfNewest() {
        var gate = RequestGate<String>()
        let a = gate.begin("A")
        XCTAssertTrue(gate.accepts(a, current: "A"))
        XCTAssertFalse(gate.accepts(a, current: "B"), "selection moved to B without a new request yet")
    }

    // MARK: DocsAreaPick (문서 모음 복구)

    private let recent = "__recent"

    func testCachedAreaReplacedByServerAreaRecovers() {
        // cache had 모음 A (picked because nothing was recent); the server now lists only B
        XCTAssertEqual(DocsAreaPick.recover(current: "A", recentArea: recent, areaIDs: ["B"], hasRecentDocs: false, isReading: false), "B")
        // with recent docs, the vanished 모음 falls back to 최근 본 문서
        XCTAssertEqual(DocsAreaPick.recover(current: "A", recentArea: recent, areaIDs: ["B"], hasRecentDocs: true, isReading: false), recent)
        // nothing left at all: 최근 본 문서
        XCTAssertEqual(DocsAreaPick.recover(current: "A", recentArea: recent, areaIDs: [], hasRecentDocs: false, isReading: false), recent)
    }

    func testValidSelectionIsKept() {
        XCTAssertEqual(DocsAreaPick.recover(current: "B", recentArea: recent, areaIDs: ["A", "B"], hasRecentDocs: false, isReading: false), "B")
        XCTAssertEqual(DocsAreaPick.recover(current: "B", recentArea: recent, areaIDs: ["A", "B"], hasRecentDocs: true, isReading: true), "B")
        XCTAssertEqual(DocsAreaPick.recover(current: recent, recentArea: recent, areaIDs: ["A"], hasRecentDocs: true, isReading: false), recent,
                       "최근 본 문서 with docs in it stays")
    }

    func testEmptyRecentMovesToFirstAreaOnlyWhenNothingIsOpen() {
        XCTAssertEqual(DocsAreaPick.recover(current: recent, recentArea: recent, areaIDs: ["A", "B"], hasRecentDocs: false, isReading: false), "A")
        XCTAssertEqual(DocsAreaPick.recover(current: recent, recentArea: recent, areaIDs: ["A"], hasRecentDocs: false, isReading: true), recent)
        XCTAssertEqual(DocsAreaPick.recover(current: recent, recentArea: recent, areaIDs: [], hasRecentDocs: false, isReading: false), recent,
                       "list not there yet: wait")
    }

    // MARK: RangeNotice (캘린더 안내는 생긴 범위에서만)

    func testNoticeShowsOnlyForItsRange() {
        let n = RangeNotice(kind: .sync, text: "구글에서 새로 받지 못했어요.", range: "2026-11-30~2027-01-11")
        XCTAssertEqual(RangeNotice.visible(n, range: "2026-11-30~2027-01-11"), n)
        XCTAssertNil(RangeNotice.visible(n, range: "2026-12-28~2027-02-08"), "a late failure from the range left behind stays hidden")
        XCTAssertNil(RangeNotice.visible(nil, range: "x"))
    }

    func testSuccessClearsOnlyItsOwnKindAndRange() {
        let load = RangeNotice(kind: .load, text: "일정을 불러오지 못했어요.", range: "r1")
        let sync = RangeNotice(kind: .sync, text: "구글 오류", range: "r1")
        XCTAssertNil(RangeNotice.cleared(load, after: .load, range: "r1"))
        XCTAssertEqual(RangeNotice.cleared(sync, after: .load, range: "r1"), sync, "reading the saved list doesn't fix the Google sync")
        XCTAssertNil(RangeNotice.cleared(sync, after: .sync, range: "r1"))
        XCTAssertEqual(RangeNotice.cleared(load, after: .load, range: "r2"), load, "another range's success doesn't clear it")
    }
}
