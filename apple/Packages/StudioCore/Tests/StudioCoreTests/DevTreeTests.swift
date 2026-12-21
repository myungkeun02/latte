import XCTest
@testable import StudioCore

/// The 개발 list as a tree (Claude desktop sidebar style): nesting, sessions whose parent is elsewhere, loops.
final class DevTreeTests: XCTestCase {
    func session(_ id: String, parent: String? = nil, minutesAgo: Double = 0, repo: String = "ax-devstudio", status: String = "idle", waiting: Bool = false) -> DevSession {
        var o: [String: Any] = [
            "id": id, "source": "claude-code", "title": id, "repoName": repo, "repoPath": "/x/\(repo)", "model": "claude:opus",
            "status": status, "turnCount": 1, "lastLine": "",
            "updatedAt": ISO8601DateFormatter().string(from: Date(timeIntervalSince1970: 1_800_000_000 - minutesAgo * 60)),
        ]
        if let parent { o["parentId"] = parent }
        if waiting { o["waiting"] = ["kind": "proposal", "id": "sp-1", "title": "나눠서", "count": 1] }
        return try! AXJSON.decoder.decode(DevSession.self, from: JSONSerialization.data(withJSONObject: o))
    }

    func lines(_ t: DevTree, collapsed: Set<String> = []) -> [String] {
        t.rows(collapsed: collapsed).map { String(repeating: "  ", count: $0.depth) + $0.session.id + ($0.detachedParent.map { " ↳\($0)" } ?? "") }
    }

    func testNestsChildrenAndGrandchildrenUnderTheirParent() {
        let t = DevTree([
            session("root", minutesAgo: 10), session("child", parent: "root", minutesAgo: 5),
            session("grand", parent: "child", minutesAgo: 6), session("other", minutesAgo: 1), session("child2", parent: "root", minutesAgo: 20),
        ])
        XCTAssertEqual(lines(t), ["other", "root", "  child", "    grand", "  child2"])
        XCTAssertEqual(t.count, 5)
        XCTAssertEqual(t.rows().first { $0.id == "root" }?.childCount, 2)
    }

    func testABusyChildKeepsItsParentNearTheTop() {
        let t = DevTree([session("new", minutesAgo: 5), session("old", minutesAgo: 60), session("kid", parent: "old", minutesAgo: 1)])
        XCTAssertEqual(lines(t), ["old", "  kid", "new"])
    }

    func testAParentThatIsNotInTheListMakesARootThatPointsAtIt() {
        let t = DevTree([session("kid", parent: "elsewhere"), session("grand", parent: "kid", minutesAgo: 1)])
        XCTAssertEqual(lines(t), ["kid ↳elsewhere", "  grand"])
    }

    func testLoopsAndSelfLinksShowEverySessionOnce() {
        let loop = DevTree([session("a", parent: "b", minutesAgo: 1), session("b", parent: "a", minutesAgo: 2), session("self", parent: "self", minutesAgo: 3)])
        XCTAssertEqual(lines(loop), ["a", "  b", "self"])
        let long = DevTree([session("x", parent: "z"), session("y", parent: "x"), session("z", parent: "y")])
        XCTAssertEqual(Set(long.rows().map(\.id)), ["x", "y", "z"])
        XCTAssertEqual(long.rows().count, 3)
        XCTAssertEqual(DevTree([session("d"), session("d")]).count, 1)
        XCTAssertEqual(DevTree([]).rows().count, 0)
    }

    func testCollapsingHidesEverythingBelowAndFlagsWorkUnderneath() {
        let t = DevTree([session("root", minutesAgo: 9), session("kid", parent: "root", minutesAgo: 8), session("grand", parent: "kid", minutesAgo: 7, waiting: true)])
        XCTAssertEqual(lines(t, collapsed: ["root"]), ["root"])
        let root = t.rows(collapsed: ["root"]).first!
        XCTAssertTrue(root.collapsed)
        XCTAssertTrue(root.activeBelow)
        XCTAssertEqual(lines(t, collapsed: ["kid"]), ["root", "  kid"])
        // collapsing a leaf changes nothing
        XCTAssertFalse(t.rows(collapsed: ["grand"]).last!.collapsed)
        XCTAssertFalse(DevTree([session("solo", status: "running")]).rows().first!.activeBelow)
    }

    func testATreeStaysInItsParentsFolderUnlessTheOwnerMovedIt() {
        var org = DevOrg()
        let parent = session("p", repo: "ax-devstudio"), kid = session("k", parent: "p", repo: "sub"), grand = session("g", parent: "k", repo: "wt")
        let by = Dictionary(uniqueKeysWithValues: [parent, kid, grand].map { ($0.id, $0) })
        XCTAssertEqual(org.folderKey(of: grand, in: by), "ax-devstudio")
        org.assign["k"] = "elsewhere"
        XCTAssertEqual(org.folderKey(of: kid, in: by), "elsewhere")
        XCTAssertEqual(org.folderKey(of: grand, in: by), "elsewhere")
        XCTAssertEqual(org.folderKey(of: parent, in: by), "ax-devstudio")
        // a moved-to folder that was deleted no longer counts
        org.assign["k"] = "f_gone"
        XCTAssertEqual(org.folderKey(of: grand, in: by), "ax-devstudio")
        // an archived parent leaves its children in their own repository
        org.assign = [:]; org.archived = ["p"]
        XCTAssertEqual(org.folderKey(of: kid, in: by), "sub")
        // a parent that is not loaded: own repository
        XCTAssertEqual(org.folderKey(of: kid, in: [:]), "sub")
        // loops end
        let a = session("a", parent: "b", repo: "ra"), b = session("b", parent: "a", repo: "rb")
        XCTAssertFalse(org.folderKey(of: a, in: ["a": a, "b": b]).isEmpty)
    }

    func testPinningAParentPinsItsTree() {
        var org = DevOrg()
        let parent = session("p"), kid = session("k", parent: "p"), other = session("o")
        let by = Dictionary(uniqueKeysWithValues: [parent, kid, other].map { ($0.id, $0) })
        XCTAssertFalse(org.isPinnedTree(kid, in: by))
        org.pinned = ["p"]
        XCTAssertTrue(org.isPinnedTree(kid, in: by))
        XCTAssertFalse(org.isPinnedTree(other, in: by))
        org.archived = ["p"]
        XCTAssertFalse(org.isPinnedTree(kid, in: by))
    }

    func testWorkingTreesRollUpRunningChildToIdleParentAndHideChildWhenCollapsed() {
        let now = Date(timeIntervalSince1970: 1_800_000_000)
        let parent = session("main", minutesAgo: 15, status: "idle")
        let runningChild = session("sub-run", parent: "main", minutesAgo: 1, status: "running")
        let idleChild = session("sub-idle", parent: "main", minutesAgo: 3, status: "idle")
        let idleSolo = session("solo-idle", minutesAgo: 2, status: "idle")

        let tree = DevTree.workingTrees(in: [parent, runningChild, idleChild, idleSolo], now: now)
        XCTAssertEqual(tree.roots.map(\.id), ["main"])
        XCTAssertEqual(tree.allSessionIds, Set(["main", "sub-run", "sub-idle"]))
        XCTAssertFalse(tree.allSessionIds.contains("solo-idle"))

        // Default-collapsed: only the Main Session row appears at root
        let collapsedRows = tree.rows(collapsed: tree.parentIds, now: now)
        XCTAssertEqual(collapsedRows.map(\.id), ["main"])
        let mainRow = try! XCTUnwrap(collapsedRows.first)
        XCTAssertTrue(mainRow.collapsed)
        XCTAssertEqual(mainRow.childCount, 2)
        XCTAssertEqual(mainRow.workingBelowCount, 1)
        XCTAssertEqual(mainRow.activeBelowCount, 1)
        XCTAssertTrue(mainRow.isEffectivelyWorking)
        XCTAssertFalse(mainRow.isSubsession)

        // Expanded: Main Session + both subsessions appear underneath with accurate hierarchy flags
        let expandedRows = tree.rows(collapsed: [], now: now)
        XCTAssertEqual(expandedRows.map(\.id), ["main", "sub-run", "sub-idle"])
        XCTAssertEqual(expandedRows[1].depth, 1)
        XCTAssertTrue(expandedRows[1].isSubsession)
        XCTAssertTrue(expandedRows[1].isEffectivelyWorking)
        XCTAssertFalse(expandedRows[1].isLastSibling)
        XCTAssertTrue(expandedRows[2].isSubsession)
        XCTAssertFalse(expandedRows[2].isEffectivelyWorking)
        XCTAssertTrue(expandedRows[2].isLastSibling)
    }

    func testWorkingTreesRollUpMultiLevelRunningGrandchildToRootMainSession() {
        let now = Date(timeIntervalSince1970: 1_800_000_000)
        let root = session("root", minutesAgo: 20, status: "idle")
        let mid = session("mid", parent: "root", minutesAgo: 10, status: "idle")
        let grand = session("grand", parent: "mid", minutesAgo: 1, status: "running")
        let waitingSibling = session("wait-sib", parent: "root", minutesAgo: 5, status: "idle", waiting: true)

        let tree = DevTree.workingTrees(in: [root, mid, grand, waitingSibling], now: now)
        XCTAssertEqual(tree.roots.map(\.id), ["root"])
        XCTAssertEqual(tree.allSessionIds, Set(["root", "mid", "grand", "wait-sib"]))

        let collapsedRows = tree.rows(collapsed: tree.parentIds, now: now)
        XCTAssertEqual(collapsedRows.map(\.id), ["root"])
        let rootRow = collapsedRows[0]
        XCTAssertEqual(rootRow.workingBelowCount, 1)
        XCTAssertEqual(rootRow.activeBelowCount, 2) // grand (running) + wait-sib (waiting)
        XCTAssertTrue(rootRow.isEffectivelyWorking)

        // Expand root only -> mid & wait-sib appear, mid still collapsed with workingBelowCount == 1
        let rootExpanded = tree.rows(collapsed: tree.parentIds.subtracting(["root"]), now: now)
        XCTAssertEqual(rootExpanded.map(\.id), ["root", "mid", "wait-sib"])
        let midRow = rootExpanded[1]
        XCTAssertEqual(midRow.workingBelowCount, 1)
        XCTAssertTrue(midRow.isEffectivelyWorking)
        XCTAssertTrue(midRow.collapsed)

        // Expand both root and mid -> grand appears at depth 2 with ancestor rail info
        let allExpanded = tree.rows(collapsed: [], now: now)
        XCTAssertEqual(allExpanded.map(\.id), ["root", "mid", "grand", "wait-sib"])
        XCTAssertEqual(allExpanded[2].depth, 2)
        XCTAssertEqual(allExpanded[2].ancestorHasNext, [true]) // mid has next sibling wait-sib
        XCTAssertTrue(allExpanded[2].isLastSibling)
    }

    func testWorkingTreesExcludesAllIdleAndWaitingOnlyTrees() {
        let now = Date(timeIntervalSince1970: 1_800_000_000)
        let idleParent = session("idle-p", minutesAgo: 10, status: "idle")
        let waitingChild = session("wait-c", parent: "idle-p", minutesAgo: 1, status: "idle", waiting: true)
        let tree = DevTree.workingTrees(in: [idleParent, waitingChild], now: now)
        XCTAssertTrue(tree.roots.isEmpty)
        XCTAssertTrue(tree.allSessionIds.isEmpty)
    }
}

@MainActor
final class DevProposalTests: XCTestCase {
    func testProposalEventsLandOnTheTurnAndTheAnswerShowsAtOnce() async {
        let dev = DevStore(client: { nil })
        let json = #"{"id":"studio:p","source":"studio","title":"t","repoName":"r","repoPath":"/x","model":"claude:sonnet","status":"running","updatedAt":"2026-12-01T00:00:00.000Z","turnCount":1,"lastLine":"","waiting":{"kind":"proposal","id":"sp-1","title":"테스트 정리","count":1}}"#
        var s = try! AXJSON.decoder.decode(DevSession.self, from: Data(json.utf8))
        XCTAssertEqual(s.waiting, DevWaiting(kind: "proposal", id: "sp-1", title: "테스트 정리", count: 1))
        s.turns = [DevTurn(id: "a1", role: "assistant", text: "", status: "running")]
        dev.details[s.id] = s
        let msg = SSEMessage(event: "proposal", id: "3", data: #"{"sessionId":"studio:p","turnId":"a1","proposal":{"id":"sp-1","title":"테스트 정리","brief":"테스트를 정리해 줘","model":"codex:default","worktree":false,"state":"pending","at":"2026-12-02T00:00:00Z"}}"#)
        guard let ev = DevStreamEvent.parse(msg) else { return XCTFail("proposal event did not parse") }
        dev.apply(ev, to: s.id)
        let card = dev.details[s.id]!.turns!.first!.proposals!.first!
        XCTAssertEqual(card.model, "codex:default")
        XCTAssertFalse(card.worktree)
        XCTAssertTrue(card.isPending)
        // offline/network failure rolls back to pending (never falsely marks expired unless server returns 410/404)
        let child = await dev.answer(s.id, proposal: card, create: true, title: "다른 제목", model: "claude:sonnet")
        XCTAssertNil(child)
        XCTAssertEqual(dev.details[s.id]?.turns?.first?.proposals?.first?.state, "pending")
        XCTAssertEqual(dev.details[s.id]?.waiting?.id, "sp-1")
        // the stream's word is final
        dev.apply(DevStreamEvent.parse(SSEMessage(event: "proposal", id: "4", data: #"{"sessionId":"studio:p","turnId":"a1","proposal":{"id":"sp-1","title":"다른 제목","brief":"b","model":"claude:sonnet","worktree":false,"state":"created","childId":"studio:kid"}}"#))!, to: s.id)
        XCTAssertEqual(dev.details[s.id]?.turns?.first?.proposals?.count, 1)
        XCTAssertEqual(dev.details[s.id]?.turns?.first?.proposals?.first?.childId, "studio:kid")
        dev.setProposal(s.id, "sp-1", state: "declined", childId: nil)
        XCTAssertEqual(dev.details[s.id]?.turns?.first?.proposals?.first?.state, "created")
    }

    func testOldServersWithoutTheFieldsStillDecode() throws {
        let s = try AXJSON.decoder.decode(DevSession.self, from: Data(#"{"id":"x"}"#.utf8))
        XCTAssertNil(s.waiting)
        let t = try AXJSON.decoder.decode(DevTurn.self, from: Data(#"{"id":"t","proposals":[{"id":"sp"}]}"#.utf8))
        XCTAssertEqual(t.proposals?.first?.state, "pending")
        XCTAssertTrue(t.proposals?.first?.worktree ?? false)
        XCTAssertNil(t.fromReport)
        let wake = try AXJSON.decoder.decode(DevTurn.self, from: Data(#"{"id":"w","role":"user","text":"A sub-session report arrived","fromReport":true}"#.utf8))
        XCTAssertEqual(wake.fromReport, true)
    }
}
