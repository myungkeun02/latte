import XCTest
@testable import StudioCore

final class ViewerTerminalStateTests: XCTestCase {
    // MARK: RemotePath (원격 파일 › 경로로 가기)

    private let home = "/Users/developer"

    func testBlankInputOpensNothing() {
        XCTAssertNil(RemotePath.resolve("", home: home, current: "/tmp"))
        XCTAssertNil(RemotePath.resolve("   \n", home: home, current: "/tmp"))
    }

    func testTildeExpandsToHome() {
        XCTAssertEqual(RemotePath.resolve("~", home: home, current: "/tmp"), "/Users/developer")
        XCTAssertEqual(RemotePath.resolve("~/", home: home, current: "/tmp"), "/Users/developer")
        XCTAssertEqual(RemotePath.resolve(" ~/Documents/AX ", home: home, current: "/tmp"), "/Users/developer/Documents/AX")
    }

    func testRelativeNamesResolveAgainstTheFolderOnScreen() {
        XCTAssertEqual(RemotePath.resolve("src", home: home, current: "/Users/developer/dev"), "/Users/developer/dev/src")
        XCTAssertEqual(RemotePath.resolve("../Downloads", home: home, current: "/Users/developer/dev"), "/Users/developer/Downloads")
        XCTAssertEqual(RemotePath.resolve("./a/./b", home: home, current: "/"), "/a/b")
    }

    func testAbsolutePathsAreNormalized() {
        XCTAssertEqual(RemotePath.resolve("/var//log/", home: home, current: "/tmp"), "/var/log")
        XCTAssertEqual(RemotePath.resolve("/", home: home, current: "/tmp"), "/")
        XCTAssertEqual(RemotePath.resolve("/../../etc", home: home, current: "/tmp"), "/etc")
    }

    func testOtherUsersTildeIsTreatedAsARelativeName() {
        // SFTP cannot expand ~other; it stays a plain name under the current folder rather than a guess.
        XCTAssertEqual(RemotePath.resolve("~other", home: home, current: "/Users"), "/Users/~other")
    }

    func testNormalizeKeepsRoot() {
        XCTAssertEqual(RemotePath.normalize(""), "/")
        XCTAssertEqual(RemotePath.normalize("/.."), "/")
        XCTAssertEqual(RemotePath.normalize("/a/b/../../.."), "/")
    }

    // MARK: EphemeralSweep (SFTP preview temp folders)

    func testStaleNamesSkipsFreshAndKeptFolders() {
        let now = Date(timeIntervalSince1970: 1_000_000)
        let items: [EphemeralSweep.Item] = [
            .init(name: "old", modified: now.addingTimeInterval(-2 * 86_400)),
            .init(name: "fresh", modified: now.addingTimeInterval(-60)),
            .init(name: "old-but-open", modified: now.addingTimeInterval(-3 * 86_400)),
            .init(name: "no-date", modified: nil),
        ]
        let stale = EphemeralSweep.staleNames(items, now: now, maxAge: 86_400, keep: ["old-but-open"])
        XCTAssertEqual(Set(stale), ["old", "no-date"])
    }

    func testSweepRemovesOnlyStaleFoldersOnDisk() throws {
        let fm = FileManager.default
        let root = fm.temporaryDirectory.appendingPathComponent("ax-sweep-test-\(UUID().uuidString)", isDirectory: true)
        defer { try? fm.removeItem(at: root) }
        let old = root.appendingPathComponent("old", isDirectory: true)
        let fresh = root.appendingPathComponent("fresh", isDirectory: true)
        try fm.createDirectory(at: old, withIntermediateDirectories: true)
        try fm.createDirectory(at: fresh, withIntermediateDirectories: true)
        try Data("x".utf8).write(to: old.appendingPathComponent("a.txt"))
        let twoDaysAgo = Date.now.addingTimeInterval(-2 * 86_400)
        try fm.setAttributes([.modificationDate: twoDaysAgo], ofItemAtPath: old.path)

        let removed = EphemeralSweep.sweep(root: root, maxAge: 86_400)

        XCTAssertEqual(removed, 1)
        XCTAssertFalse(fm.fileExists(atPath: old.path))
        XCTAssertTrue(fm.fileExists(atPath: fresh.path))
    }

    func testSweepOfMissingRootDoesNothing() {
        let missing = FileManager.default.temporaryDirectory.appendingPathComponent("ax-sweep-missing-\(UUID().uuidString)")
        XCTAssertEqual(EphemeralSweep.sweep(root: missing, maxAge: 0), 0)
    }

    // MARK: KeyedLoadState (구글 드라이브 폴더 · 원격 파일 폴더)

    func testCancelledOldRequestDoesNotStopTheNewSpinner() {
        var s = KeyedLoadState<String>()
        let root = s.begin("a|root")
        let b = s.begin("a|folderB")      // the owner opened another folder; the old request gets cancelled
        XCTAssertFalse(s.cancel(root))
        XCTAssertTrue(s.loading, "the folder being opened is still loading")
        XCTAssertFalse(s.finish(root, failed: true), "a late result for the old folder must not be shown")
        XCTAssertTrue(s.loading)
        XCTAssertFalse(s.failed)
        XCTAssertTrue(s.finish(b, failed: false))
        XCTAssertFalse(s.loading)
    }

    func testFailureDoesNotFollowToTheNextFolder() {
        var s = KeyedLoadState<String>()
        let a = s.begin("a|A")
        s.finish(a, failed: true)
        XCTAssertTrue(s.failed)
        _ = s.begin("a|B")
        XCTAssertFalse(s.failed, "folder B must show its spinner, not folder A's 폴더를 열지 못했어요")
        XCTAssertTrue(s.isCurrent("a|B"))
        XCTAssertFalse(s.isCurrent("a|A"))
    }

    func testRetryOfTheSameFolderKeepsTheFailureUntilItAnswers() {
        var s = KeyedLoadState<String>()
        let first = s.begin("a|A")
        s.finish(first, failed: true)
        let retry = s.begin("a|A")        // 다시 해 보기
        XCTAssertTrue(s.failed)
        XCTAssertTrue(s.loading)
        XCTAssertTrue(s.cancel(retry))
        XCTAssertFalse(s.loading)
        XCTAssertTrue(s.failed, "a cancelled retry leaves the retry panel up")
        let again = s.begin("a|A")
        XCTAssertTrue(s.finish(again, failed: false))
        XCTAssertFalse(s.failed)
    }

    /// Codex repro 1: the .task load and a manual 새로고침 of the same folder overlap; the newer one answers first.
    func testStaleFailureOfSameFolderCannotWipeNewerListing() {
        var s = KeyedLoadState<String>()
        let r1 = s.begin("a|A")
        let r2 = s.begin("a|A")
        XCTAssertNotEqual(r1, r2, "same folder, different requests")
        XCTAssertTrue(s.finish(r2, failed: false))
        XCTAssertFalse(s.finish(r1, failed: true), "the older request's failure must be ignored")
        XCTAssertFalse(s.failed, "the valid listing stays")
        XCTAssertFalse(s.loading)
    }

    /// Codex repro 2: A → B → A again; the first A request's cancellation arrives last.
    func testCancelOfEarlierRequestForSameKeyKeepsSpinner() {
        var s = KeyedLoadState<String>()
        let r1 = s.begin("a|A")
        _ = s.begin("a|B")
        let r3 = s.begin("a|A")
        XCTAssertFalse(s.cancel(r1), "request #1 is not the newest even though its folder is on screen again")
        XCTAssertTrue(s.loading, "request #3 is still running")
        XCTAssertFalse(s.finish(r1, failed: false))
        XCTAssertTrue(s.loading)
        XCTAssertTrue(s.finish(r3, failed: false))
        XCTAssertFalse(s.loading)
    }

    /// 원격 파일: inline 다시 해 보기 in flight, then 더보기 › 새로고침; the refresh lists the folder, the retry fails late.
    func testRemoteFolderRetryFailingAfterRefreshKeepsListing() {
        var s = KeyedLoadState<String>()
        let retry = s.begin("/Users/developer")
        let refresh = s.begin("/Users/developer")
        XCTAssertTrue(s.finish(refresh, failed: false))
        XCTAssertFalse(s.finish(retry, failed: true))
        XCTAssertFalse(s.failed)
        XCTAssertFalse(s.loading)
    }

    func testRequestIDsGrowAndNothingStartedReadsAsIdle() {
        var s = KeyedLoadState<String>()
        XCTAssertEqual(s.latestID, 0)
        XCTAssertFalse(s.loading)
        let a = s.begin("x"), b = s.begin("x"), c = s.begin("y")
        XCTAssertLessThan(a.id, b.id)
        XCTAssertLessThan(b.id, c.id)
        XCTAssertEqual(s.latestID, c.id)
        XCTAssertTrue(s.isLatest(c))
        XCTAssertFalse(s.isLatest(b))
    }
}
