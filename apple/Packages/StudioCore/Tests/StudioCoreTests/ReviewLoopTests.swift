import Foundation
import Testing
@testable import StudioCore

@Suite("Orca Review Loop (#1 Fan-out, #5 Diff Annotator & Git Loop, #8 Issues)")
struct ReviewLoopTests {
    static let samplePatch = """
    diff --git a/src/app.ts b/src/app.ts
    index 1111111..2222222 100644
    --- a/src/app.ts
    +++ b/src/app.ts
    @@ -10,4 +10,5 @@ export function greet() {
       const a = 1;
    -  const b = 2;
    +  const b = 20;
    +  const c = 30;
       return a + b;
    @@ -40,3 +41,4 @@ export function bye() {
       return 'ok';
    +  // trailing note
    diff --git a/src/new.ts b/src/new.ts
    new file mode 100644
    --- /dev/null
    +++ b/src/new.ts
    @@ -0,0 +1,2 @@
    +export const created = true;
    +export const count = 2;
    """

    @Test("UnifiedDiffParser extracts files, hunks, exact old/new line numbers, and standalone hunk patches")
    func parseAndExtractHunks() {
        let files = UnifiedDiffParser.parse(Self.samplePatch)
        #expect(files.count == 2)
        let app = files[0]
        #expect(app.displayPath == "src/app.ts")
        #expect(app.hunks.count == 2)
        #expect(app.additions == 3)
        #expect(app.deletions == 1)

        let h0 = app.hunks[0]
        #expect(h0.lines.count == 5)
        #expect(h0.lines[0].oldLine == 10 && h0.lines[0].newLine == 10 && h0.lines[0].kind == .context)
        #expect(h0.lines[1].oldLine == 11 && h0.lines[1].newLine == nil && h0.lines[1].kind == .deletion)
        #expect(h0.lines[2].oldLine == nil && h0.lines[2].newLine == 11 && h0.lines[2].kind == .addition)
        #expect(h0.lines[3].oldLine == nil && h0.lines[3].newLine == 12 && h0.lines[3].kind == .addition)
        #expect(h0.lines[4].oldLine == 12 && h0.lines[4].newLine == 13 && h0.lines[4].kind == .context)

        // Standalone patch for hunk #1 only omits hunk #0
        let onlySecond = app.standalonePatch(forHunkIndices: [1])
        #expect(onlySecond.contains("@@ -40,3 +41,4 @@"))
        #expect(!onlySecond.contains("const b = 20"))
        #expect(onlySecond.contains("+++ b/src/app.ts"))

        let created = files[1]
        #expect(created.displayPath == "src/new.ts")
        #expect(created.hunks.count == 1)
        #expect(created.hunks[0].lines[0].newLine == 1)
        let newPatch = created.standalonePatch(forHunkIndices: [0])
        #expect(newPatch.contains("--- /dev/null"))
        #expect(newPatch.contains("+++ b/src/new.ts"))
        #expect(newPatch.contains("+export const created = true;"))
    }

    @Test("UnifiedDiffParser handles edge cases: empty patch, blank context lines, CRLF, no-newline meta, deleted & renamed files")
    func parseEdgeCases() {
        #expect(UnifiedDiffParser.parse("").isEmpty)

        // Empty context line (whitespace stripped) must still advance old/new line numbers
        let blankCtx = "diff --git a/a.swift b/a.swift\r\n--- a/a.swift\r\n+++ b/a.swift\r\n@@ -1,3 +1,3 @@\r\n let x = 1\r\n\r\n-let y = 2\r\n+let y = 3\r\n\\ No newline at end of file\r\n"
        let parsed = UnifiedDiffParser.parse(blankCtx)
        #expect(parsed.count == 1)
        let lines = parsed[0].hunks[0].lines
        #expect(lines[0].newLine == 1)
        #expect(lines[1].kind == .context && lines[1].newLine == 2 && lines[1].oldLine == 2)
        #expect(lines[2].kind == .deletion && lines[2].oldLine == 3)
        #expect(lines[3].kind == .addition && lines[3].newLine == 3)
        #expect(lines[4].kind == .meta && !lines[4].isCommentable)

        // Deleted file + renamed file + omitted count (@@ -5 +5 @@)
        let delAndRename = """
        diff --git a/old.txt b/old.txt
        deleted file mode 100644
        --- a/old.txt
        +++ /dev/null
        @@ -5 +0,0 @@
        -bye
        diff --git a/dir b/old name.ts b/dir b/new name.ts
        similarity index 90%
        rename from dir b/old name.ts
        rename to dir b/new name.ts
        --- a/dir b/old name.ts
        +++ b/dir b/new name.ts
        @@ -1 +1 @@
        -old
        +new
        """
        let files = UnifiedDiffParser.parse(delAndRename)
        #expect(files.count == 2)
        #expect(files[0].displayPath == "old.txt")
        #expect(files[0].hunks[0].oldStart == 5 && files[0].hunks[0].oldCount == 1)
        #expect(files[1].oldPath == "dir b/old name.ts")
        #expect(files[1].displayPath == "dir b/new name.ts")

        // Plain multi-file unified diff without `diff --git` headers must split files once hunk counts are exhausted
        let plainMulti = """
        --- a/first.txt
        +++ b/first.txt
        @@ -1,1 +1,1 @@
        -one
        +ONE
        --- a/second.txt
        +++ b/second.txt
        @@ -1,1 +1,1 @@
        -two
        +TWO
        """
        let plainFiles = UnifiedDiffParser.parse(plainMulti)
        #expect(plainFiles.count == 2)
        #expect(plainFiles[0].displayPath == "first.txt")
        #expect(plainFiles[1].displayPath == "second.txt")

        // A deleted line starting with `-- ` (so raw line starts with `--- `) inside an active hunk must remain a deletion, not start a new file
        let sqlCommentDiff = """
        --- a/query.sql
        +++ b/query.sql
        @@ -1,2 +1,1 @@
        --- old sql comment
         SELECT 1;
        """
        let sqlFiles = UnifiedDiffParser.parse(sqlCommentDiff)
        #expect(sqlFiles.count == 1)
        #expect(sqlFiles[0].hunks[0].lines[0].kind == .deletion)
        #expect(sqlFiles[0].hunks[0].lines[0].content == "-- old sql comment")
    }

    @Test("DiffLineRange clamps multi-line drag within contiguous commentable lines")
    func clampLineRange() {
        let commentable: Set<Int> = [10, 11, 12, 13, 20, 21]
        #expect(DiffLineRange.clampFocus(anchor: 10, focus: 13, commentable: commentable) == 13)
        #expect(DiffLineRange.clampFocus(anchor: 11, focus: 21, commentable: commentable) == 13)
        #expect(DiffLineRange.clampFocus(anchor: 21, focus: 10, commentable: commentable) == 20)

        let single = DiffLineRange(startLine: 12, endLine: 12, side: .new)
        #expect(single.anchorLabel(file: "src/app.ts") == "src/app.ts:12")
        let multi = DiffLineRange.ordered(15, 11, side: .new)
        #expect(multi.anchorLabel(file: "src/app.ts") == "src/app.ts:11-15")
        let del = DiffLineRange(startLine: 11, endLine: 11, side: .old)
        #expect(del.anchorLabel(file: "src/app.ts") == "src/app.ts:11 (삭제 줄)")
    }

    @Test("DiffAnnotationFormatter batches only unsent & unresolved comments by default, clips long excerpts, and quotes multiline notes")
    func formatAnnotationBatch() {
        let longExcerpt = (1...16).map { "+line \($0)" }.joined(separator: "\n")
        let notes = [
            DiffAnnotation(id: "2", filePath: "b.swift", startLine: 30, endLine: 30, codeExcerpt: "+let x = 1", comment: "줄1\n줄2"),
            DiffAnnotation(id: "1", filePath: "a.swift", startLine: 10, endLine: 14, codeExcerpt: longExcerpt, comment: "에러 처리를 추가해 주세요"),
            DiffAnnotation(id: "3", filePath: "a.swift", startLine: 50, endLine: 50, codeExcerpt: "+// done", comment: "이미 해결됨", resolved: true),
            DiffAnnotation(id: "4", filePath: "c.swift", startLine: 5, endLine: 5, codeExcerpt: "+// sent", comment: "이미 전송됨", sent: true),
        ]
        let prompt = DiffAnnotationFormatter.formatBatch(notes, extraNote: "테스트도 같이 돌려 주세요")
        #expect(prompt.contains("코멘트 2건"))
        #expect(prompt.contains("`a.swift:10-14`"))
        #expect(prompt.contains("`b.swift:30`"))
        #expect(prompt.contains("> 줄1\n> 줄2"))
        #expect(!prompt.contains("+line 15"))
        #expect(!prompt.contains("이미 해결됨"))
        #expect(!prompt.contains("이미 전송됨"))

        // Explicit includeSent includes unresolved sent comments too
        let resend = DiffAnnotationFormatter.formatBatch(notes, includeSent: true)
        #expect(resend.contains("코멘트 3건"))
        #expect(resend.contains("이미 전송됨"))

        // Code excerpt containing triple backticks gets a longer fence so Markdown never breaks
        let fencedNote = DiffAnnotation(id: "5", filePath: "doc.md", startLine: 1, endLine: 2, codeExcerpt: "+```ts\n+const x = 1\n+```", comment: "코드 블록 확인")
        let fencedPrompt = DiffAnnotationFormatter.formatBatch([fencedNote])
        #expect(fencedPrompt.contains("````diff\n"))
        #expect(fencedPrompt.contains("\n````\n> 코드 블록 확인"))
    }

    @Test("DiffURLSafety allows only http/https schemes")
    func urlSafety() {
        #expect(DiffURLSafety.safeWebURL("https://github.com/org/repo/pull/1") != nil)
        #expect(DiffURLSafety.safeWebURL("http://localhost:3000") != nil)
        #expect(DiffURLSafety.safeWebURL("file:///etc/passwd") == nil)
        #expect(DiffURLSafety.safeWebURL("javascript:alert(1)") == nil)
        #expect(DiffURLSafety.safeWebURL("") == nil)
        #expect(DiffURLSafety.safeWebURL("https://") == nil)
    }

    @MainActor
    @Test("DevStore annotation lifecycle: temp-isolated persistence round-trip preserves createdAt and failed send never marks sent")
    func storeAnnotationSendFailureAndCrud() async {
        let tmpFile = FileManager.default.temporaryDirectory.appendingPathComponent("ax-test-ann-\(UUID().uuidString).json")
        defer { try? FileManager.default.removeItem(at: tmpFile) }

        let store = DevStore(client: { nil }, cacheURL: nil, annotationsCacheURL: tmpFile)
        let sid = "studio:test-annot-\(UUID().uuidString)"
        let fixedDate = Date(timeIntervalSince1970: 1_765_000_000)

        let note = DiffAnnotation(id: "n1", filePath: "a.swift", startLine: 4, endLine: 6, codeExcerpt: "+x", comment: "확인 필요", createdAt: fixedDate)
        store.addAnnotation(note, to: sid)
        #expect(store.unsentAnnotations(for: sid).count == 1)

        // Round-trip persistence check: reloaded Date must match within 1s (no 2001 vs 1970 31-year drift!).
        let reloadedStore = DevStore(client: { nil }, cacheURL: nil, annotationsCacheURL: tmpFile)
        let reloaded = reloadedStore.annotations(for: sid).first
        #expect(reloaded?.id == "n1")
        #expect(abs((reloaded?.createdAt.timeIntervalSince1970 ?? 0) - fixedDate.timeIntervalSince1970) < 1.0)

        // Client is nil -> send fails -> must return false, keep sent == false, AND roll back optimistic turn & status!
        let sjson = #"{"id":"\#(sid)","source":"studio","title":"t","repoName":"r","repoPath":"/x","model":"claude:opus","status":"idle","updatedAt":"2026-12-01T00:00:00.000Z","turnCount":1,"lastLine":"hi"}"#
        var s = try! AXJSON.decoder.decode(DevSession.self, from: Data(sjson.utf8))
        s.turns = [DevTurn(id: "t0", role: "assistant", text: "hi")]
        store.details[sid] = s
        let ok = await store.sendDiffAnnotations(sid)
        #expect(ok == false)
        #expect(store.annotations(for: sid).first?.sent == false)
        #expect(store.details[sid]?.turns?.map(\.id) == ["t0"])
        #expect(store.details[sid]?.status == "idle")
        #expect(store.error != nil)

        // Toggle resolve & resolveAll & clear
        store.toggleResolveAnnotation("n1", in: sid)
        #expect(store.annotations(for: sid).first?.resolved == true)
        store.toggleResolveAnnotation("n1", in: sid)
        store.updateAnnotation("n1", in: sid, comment: "수정됨")
        #expect(store.annotations(for: sid).first?.comment == "수정됨")
        store.resolveAllAnnotations(for: sid)
        #expect(store.unresolvedAnnotations(for: sid).isEmpty)
        store.clearAnnotations(for: sid)
        #expect(store.annotations(for: sid).isEmpty)
    }

    @MainActor
    @Test("DevStore.send rolls back optimistic turn and running status on real server error")
    func storeSendRollsBackOnServerError() async {
        final class FailProtocol: URLProtocol, @unchecked Sendable {
            override class func canInit(with request: URLRequest) -> Bool { true }
            override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
            override func startLoading() {
                let res = HTTPURLResponse(url: request.url!, statusCode: 500, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
                client?.urlProtocol(self, didReceive: res, cacheStoragePolicy: .notAllowed)
                client?.urlProtocol(self, didLoad: Data(#"{"error":"server_down","message":"일시 오류"}"#.utf8))
                client?.urlProtocolDidFinishLoading(self)
            }
            override func stopLoading() {}
        }
        let cfg = URLSessionConfiguration.ephemeral
        cfg.protocolClasses = [FailProtocol.self]
        let session = URLSession(configuration: cfg)
        let api = APIClient(config: ServerConfig(baseURL: URL(string: "http://127.0.0.1:1")!, token: "t", deviceId: "d", deviceName: "d"), session: session)
        let tmpFile = FileManager.default.temporaryDirectory.appendingPathComponent("ax-test-rb-\(UUID().uuidString).json")
        defer { try? FileManager.default.removeItem(at: tmpFile) }

        let store = DevStore(client: { api }, cacheURL: nil, annotationsCacheURL: tmpFile)
        let sjson = #"{"id":"studio:rb","source":"studio","title":"t","repoName":"r","repoPath":"/x","model":"claude:opus","status":"idle","updatedAt":"2026-12-01T00:00:00.000Z","turnCount":1,"lastLine":"hi"}"#
        var s = try! AXJSON.decoder.decode(DevSession.self, from: Data(sjson.utf8))
        s.turns = [DevTurn(id: "t1", role: "assistant", text: "hi")]
        store.details[s.id] = s

        let ok = await store.send(s.id, prompt: "실패할 메시지", targets: [], mode: "each", images: [])
        #expect(ok == false)
        #expect(store.details[s.id]?.turns?.map(\.id) == ["t1"])
        #expect(store.details[s.id]?.status == "idle")
    }

    @Test("Decodes Fan-out compare/pick, Issues list, Git commit/push/PR results, and Session metadata cleanly")
    func decodeServerPayloads() throws {
        let fanoutJSON = """
        {
          "group": {
            "id": "fanout-abcd1234",
            "host": "server",
            "title": "Improve parser",
            "prompt": "Make parser faster",
            "repoPath": "/Users/developer/dev/demo",
            "status": "ready",
            "variants": [
              { "sessionId": "studio:1", "model": "claude:opus", "branch": "ax/fanout/1", "worktreePath": "/tmp/wt1", "status": "done" }
            ]
          },
          "variants": [
            {
              "variant": { "sessionId": "studio:1", "model": "claude:opus", "branch": "ax/fanout/1", "worktreePath": "/tmp/wt1", "status": "done" },
              "diff": {
                "stat": "1 file changed",
                "files": [{ "path": "a.ts", "status": "M", "additions": 4, "deletions": 1 }],
                "patch": "",
                "truncated": false,
                "git": { "branch": "ax/fanout/1", "ahead": 1, "behind": 0, "staged": 0, "unstaged": 1, "untracked": 0, "clean": false }
              }
            }
          ]
        }
        """
        let cmp = try AXJSON.decoder.decode(DevFanoutCompare.self, from: Data(fanoutJSON.utf8))
        #expect(cmp.group.id == "fanout-abcd1234")
        #expect(cmp.variants.count == 1)
        #expect(cmp.variants[0].totalAdditions == 4)
        #expect(cmp.variants[0].diff.git?.ahead == 1)

        let commitRes = try AXJSON.decoder.decode(DevGitCommitResult.self, from: Data("""
        { "committed": false, "hookFailed": true, "output": "lint failed", "stagedFiles": ["a.ts"], "fixPrompt": "fix it" }
        """.utf8))
        #expect(commitRes.committed == false && commitRes.hookFailed == true)

        let pushRes = try AXJSON.decoder.decode(DevGitPushResult.self, from: Data("""
        { "pushed": false, "branch": "ax/feat", "behindRemote": true, "output": "rejected" }
        """.utf8))
        #expect(pushRes.behindRemote == true)

        let prRes = try AXJSON.decoder.decode(DevGitCreatePrResult.self, from: Data("""
        { "number": 42, "url": "https://github.com/org/repo/pull/42", "title": "Feat", "isDraft": true }
        """.utf8))
        #expect(prRes.number == 42 && prRes.isDraft == true)

        let pickRes = try AXJSON.decoder.decode(DevFanoutPickResult.self, from: Data("""
        { "winnerSessionId": "studio:1", "mode": "cherryPick", "appliedHunks": 2, "discarded": ["studio:2"] }
        """.utf8))
        #expect(pickRes.appliedHunks == 2 && pickRes.discarded == ["studio:2"])

        // Lenient decoding for failed fanout variants with omitted/null fields
        let failedVariant = try AXJSON.decoder.decode(DevFanoutVariant.self, from: Data("""
        { "model": "codex:default", "status": "error", "error": "worktree failed" }
        """.utf8))
        #expect(failedVariant.sessionId == "" && failedVariant.status == "error")

        let issuesJSON = """
        {
          "issues": [
            {
              "source": "github",
              "id": "gh:42",
              "number": 42,
              "identifier": "#42",
              "title": "Fix race condition",
              "state": "OPEN",
              "url": "https://github.com/org/repo/issues/42",
              "labels": [{ "name": "bug", "color": "d73a4a" }],
              "assignees": ["dev"],
              "suggestedBranch": "ax/issue-42-fix-race-condition",
              "linkedSessionId": "studio:abc"
            }
          ],
          "linearEnabled": false
        }
        """
        let list = try AXJSON.decoder.decode(DevIssueList.self, from: Data(issuesJSON.utf8))
        #expect(list.linearEnabled == false)
        #expect(list.issues.count == 1)
        #expect(list.issues[0].linkedSessionId == "studio:abc")

        // Lenient fan-out list skips malformed entries without dropping valid groups
        let mixedFanoutsJSON = """
        {
          "fanouts": [
            { "id": "fanout-ok", "status": "ready" },
            { "status": "broken-missing-id" }
          ]
        }
        """
        let fanoutList = try AXJSON.decoder.decode(DevFanoutListResponse.self, from: Data(mixedFanoutsJSON.utf8))
        #expect(fanoutList.fanouts.count == 1)
        #expect(fanoutList.fanouts[0].id == "fanout-ok")
        #expect(fanoutList.fanouts[0].title == "병렬 비교")
    }

    @Test("FanoutHunkSelection excludes winner variant hunks and prunes winner keys on target switch")
    func fanoutHunkSelectionExcludesWinner() throws {
        let winnerDiff = try AXJSON.decoder.decode(DevDiff.self, from: Data("""
        { "patch": \(String(data: try JSONEncoder().encode(Self.samplePatch), encoding: .utf8)!), "truncated": false }
        """.utf8))
        let otherPatch = """
        diff --git a/src/other.ts b/src/other.ts
        --- a/src/other.ts
        +++ b/src/other.ts
        @@ -1,2 +1,3 @@
         const x = 1;
        +const y = 2;
         export default x;
        """
        let otherDiff = try AXJSON.decoder.decode(DevDiff.self, from: Data("""
        { "patch": \(String(data: try JSONEncoder().encode(otherPatch), encoding: .utf8)!), "truncated": false }
        """.utf8))

        let vWinner = DevFanoutCompareVariant(
            variant: DevFanoutVariant(sessionId: "studio:winner", model: "claude:opus"),
            diff: winnerDiff
        )
        let vOther = DevFanoutCompareVariant(
            variant: DevFanoutVariant(sessionId: "studio:other", model: "codex:default"),
            diff: otherDiff
        )
        let parsedWinner = UnifiedDiffParser.parse(Self.samplePatch)
        let parsedOther = UnifiedDiffParser.parse(otherPatch)

        let winnerKey = FanoutHunkSelection.key(sessionId: "studio:winner", file: parsedWinner[0].displayPath, hunk: parsedWinner[0].hunks[0])
        let otherKey = FanoutHunkSelection.key(sessionId: "studio:other", file: parsedOther[0].displayPath, hunk: parsedOther[0].hunks[0])

        let picked: Set<String> = [winnerKey, otherKey]
        let patches = FanoutHunkSelection.buildPatches(
            variants: [vWinner, vOther],
            parsedBySession: ["studio:winner": parsedWinner, "studio:other": parsedOther],
            pickedKeys: picked,
            excludingWinner: "studio:winner"
        )
        #expect(patches.count == 1)
        #expect(patches[0].file == "src/other.ts")
        #expect(patches[0].patch.contains("+const y = 2;"))

        // Switching winner prunes keys belonging to the new winner
        let pruned = FanoutHunkSelection.pruneWinnerKeys(picked, winnerSessionId: "studio:other")
        #expect(pruned == [winnerKey])
    }

    @MainActor
    @Test("DevStore.reload preserves annotations for archived or hidden sessions omitted from default list")
    func reloadPreservesArchivedSessionAnnotations() async {
        final class ListProtocol: URLProtocol, @unchecked Sendable {
            override class func canInit(with request: URLRequest) -> Bool { true }
            override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
            override func startLoading() {
                let payload = #"{"ok":true,"data":{"hosts":[],"models":[],"repos":[],"sessions":[{"id":"studio:visible","source":"studio","title":"vis","repoName":"r","repoPath":"/x","model":"claude:opus","status":"idle","updatedAt":"2026-12-01T00:00:00.000Z","turnCount":1,"lastLine":"ok"}]}}"#
                let res = HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
                client?.urlProtocol(self, didReceive: res, cacheStoragePolicy: .notAllowed)
                client?.urlProtocol(self, didLoad: Data(payload.utf8))
                client?.urlProtocolDidFinishLoading(self)
            }
            override func stopLoading() {}
        }
        let cfg = URLSessionConfiguration.ephemeral
        cfg.protocolClasses = [ListProtocol.self]
        let api = APIClient(config: ServerConfig(baseURL: URL(string: "http://127.0.0.1:1")!, token: "t", deviceId: "d", deviceName: "d"), session: URLSession(configuration: cfg))
        let tmpFile = FileManager.default.temporaryDirectory.appendingPathComponent("ax-test-arch-\(UUID().uuidString).json")
        defer { try? FileManager.default.removeItem(at: tmpFile) }

        let store = DevStore(client: { api }, cacheURL: nil, annotationsCacheURL: tmpFile)
        defer { store.stopListStream() }
        store.addAnnotation(
            DiffAnnotation(id: "arch-1", filePath: "src/a.ts", startLine: 10, endLine: 10, codeExcerpt: "+x", comment: "보관 세션 메모"),
            to: "studio:archived"
        )
        await store.reload()
        #expect(store.annotations(for: "studio:archived").count == 1)
        #expect(store.annotations(for: "studio:archived").first?.comment == "보관 세션 메모")
    }

    @MainActor
    @Test("DevStore.delete keeps local annotations on server failure and removes them on server success")
    func deletePreservesAnnotationsOnFailureAndCleansOnSuccess() async {
        final class ToggleProtocol: URLProtocol, @unchecked Sendable {
            nonisolated(unsafe) static var statusCode = 500
            override class func canInit(with request: URLRequest) -> Bool { true }
            override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
            override func startLoading() {
                let code = Self.statusCode
                let res = HTTPURLResponse(url: request.url!, statusCode: code, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
                client?.urlProtocol(self, didReceive: res, cacheStoragePolicy: .notAllowed)
                let body = code == 200 ? #"{"ok":true,"data":{"ok":true}}"# : #"{"error":"delete_failed","message":"실패"}"#
                client?.urlProtocol(self, didLoad: Data(body.utf8))
                client?.urlProtocolDidFinishLoading(self)
            }
            override func stopLoading() {}
        }
        let cfg = URLSessionConfiguration.ephemeral
        cfg.protocolClasses = [ToggleProtocol.self]
        let api = APIClient(config: ServerConfig(baseURL: URL(string: "http://127.0.0.1:1")!, token: "t", deviceId: "d", deviceName: "d"), session: URLSession(configuration: cfg))
        let store = DevStore(client: { api }, cacheURL: nil)
        store.addAnnotation(
            DiffAnnotation(id: "d1", filePath: "a.swift", startLine: 1, endLine: 1, codeExcerpt: "+x", comment: "보존 필요"),
            to: "studio:del-test"
        )

        ToggleProtocol.statusCode = 500
        await store.delete("studio:del-test")
        #expect(store.annotations(for: "studio:del-test").count == 1)

        ToggleProtocol.statusCode = 200
        await store.delete("studio:del-test")
        #expect(store.annotations(for: "studio:del-test").isEmpty)
    }

    @MainActor
    @Test("DevStore.createFromIssue updates linkedSessionId only for the target repository, never cross-contaminating other repos with same issue id")
    func createFromIssueScopedToTargetRepo() async {
        final class IssueProtocol: URLProtocol, @unchecked Sendable {
            override class func canInit(with request: URLRequest) -> Bool { true }
            override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
            override func startLoading() {
                let url = request.url!
                let body: String
                if url.path.contains("views/devissues") {
                    let repo = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.first(where: { $0.name == "repo" })?.value ?? ""
                    let issueUrl = repo.contains("repoB") ? "https://github.com/org/repoB/issues/42" : "https://github.com/org/repoA/issues/42"
                    body = ##"{"ok":true,"data":{"linearEnabled":false,"issues":[{"source":"github","id":"gh:42","number":42,"identifier":"#42","title":"Issue 42","state":"OPEN","url":"\##(issueUrl)","labels":[],"assignees":[]}]}}"##
                } else if url.path.contains("views/devstudio/createFromIssue") {
                    body = #"{"ok":true,"data":{"sessionId":"studio:new-repoA"}}"#
                } else {
                    body = #"{"ok":true,"data":{"hosts":[],"models":[],"repos":[],"sessions":[]}}"#
                }
                let res = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
                client?.urlProtocol(self, didReceive: res, cacheStoragePolicy: .notAllowed)
                client?.urlProtocol(self, didLoad: Data(body.utf8))
                client?.urlProtocolDidFinishLoading(self)
            }
            override func stopLoading() {}
        }
        let cfg = URLSessionConfiguration.ephemeral
        cfg.protocolClasses = [IssueProtocol.self]
        let api = APIClient(config: ServerConfig(baseURL: URL(string: "http://127.0.0.1:1")!, token: "t", deviceId: "d", deviceName: "d"), session: URLSession(configuration: cfg))
        let store = DevStore(client: { api }, cacheURL: nil)

        _ = await store.loadIssues(host: "server", repo: "/repos/repoA", state: "open")
        _ = await store.loadIssues(host: "server", repo: "/repos/repoB", state: "open")

        let issueA = DevIssue(source: "github", id: "gh:42", number: 42, identifier: "#42", title: "Issue 42", url: "https://github.com/org/repoA/issues/42")
        let created = await store.createFromIssue(host: "server", repoPath: "/repos/repoA", issue: issueA)
        #expect(created == "studio:new-repoA")

        let keyA = store.issuesKey(host: "server", repo: "/repos/repoA", state: "open")
        let keyB = store.issuesKey(host: "server", repo: "/repos/repoB", state: "open")
        #expect(store.issuesByKey[keyA]?.issues.first?.linkedSessionId == "studio:new-repoA")
        #expect(store.issuesByKey[keyB]?.issues.first?.linkedSessionId == nil)
    }

    @Test("DevDiff decodes files and patch cleanly even when git status payload is malformed or partial")
    func lenientDevDiffAndGitStatusDecoding() throws {
        let brokenGitJSON = """
        {
          "stat": "1 file changed",
          "files": [{ "path": "src/a.ts", "status": "M", "additions": 2, "deletions": 1 }],
          "patch": "diff --git a/src/a.ts b/src/a.ts\\n--- a/src/a.ts\\n+++ b/src/a.ts\\n@@ -1 +1 @@\\n-a\\n+b\\n",
          "truncated": false,
          "git": "not-an-object"
        }
        """
        let diff = try AXJSON.decoder.decode(DevDiff.self, from: Data(brokenGitJSON.utf8))
        #expect(diff.files?.count == 1)
        #expect(diff.patch?.contains("src/a.ts") == true)
        #expect(diff.git == nil)

        let partialGitJSON = """
        {
          "files": [{ "path": "src/b.ts" }],
          "git": { "branch": "feat/x", "unstaged": 2 }
        }
        """
        let partial = try AXJSON.decoder.decode(DevDiff.self, from: Data(partialGitJSON.utf8))
        #expect(partial.files?.count == 1)
        #expect(partial.git?.branch == "feat/x")
        #expect(partial.git?.ahead == 0)
        #expect(partial.git?.unstaged == 2)
        #expect(partial.git?.clean == false)
    }

    @Test("FanoutMergePolicy requires adoption before merge, explicit protected opt-in, browse/target separation, adopted-winner discard protection, and failed-send draft restoration")
    func fanoutMergePolicyRules() {
        #expect(FanoutMergePolicy.canMerge(adoptedWinnerId: nil, selectedWinnerId: "studio:1") == false)
        #expect(FanoutMergePolicy.canMerge(adoptedWinnerId: "studio:2", selectedWinnerId: "studio:1") == false)
        #expect(FanoutMergePolicy.canMerge(adoptedWinnerId: "studio:1", selectedWinnerId: "studio:1") == true)

        #expect(FanoutMergePolicy.shouldAllowProtected(mode: "merge", explicitlyAllowed: false) == false)
        #expect(FanoutMergePolicy.shouldAllowProtected(mode: "keep", explicitlyAllowed: true) == false)
        #expect(FanoutMergePolicy.shouldAllowProtected(mode: "merge", explicitlyAllowed: true) == true)

        // Browsing another variant keeps current target intact
        #expect(FanoutMergePolicy.targetAfterVariantBrowse(currentTarget: "studio:claude", adoptedWinnerId: "studio:claude", isSettled: false) == "studio:claude")
        #expect(FanoutMergePolicy.targetAfterVariantBrowse(currentTarget: "studio:codex", adoptedWinnerId: "studio:claude", isSettled: true) == "studio:claude")

        // Discard ALWAYS preserves an already-adopted winner even if selectedWinnerId pointed elsewhere or keepWinner is false
        #expect(FanoutMergePolicy.protectedKeepSessionId(adoptedWinnerId: "studio:claude", selectedWinnerId: "studio:codex", keepWinner: true) == "studio:claude")
        #expect(FanoutMergePolicy.protectedKeepSessionId(adoptedWinnerId: "studio:claude", selectedWinnerId: "", keepWinner: false) == "studio:claude")
        #expect(FanoutMergePolicy.protectedKeepSessionId(adoptedWinnerId: nil, selectedWinnerId: "studio:codex", keepWinner: true) == "studio:codex")
        #expect(FanoutMergePolicy.protectedKeepSessionId(adoptedWinnerId: nil, selectedWinnerId: "studio:codex", keepWinner: false) == nil)

        // Failed send preserves BOTH failed draft and anything typed while awaiting, and never injects attachment placeholder into empty text
        #expect(FanoutMergePolicy.restoredDraftOnFailure(currentDraft: "", savedDraft: "원래 입력", sentPrompt: "원래 입력") == "원래 입력")
        #expect(FanoutMergePolicy.restoredDraftOnFailure(currentDraft: "새로 입력 중", savedDraft: "원래 입력", sentPrompt: "원래 입력") == "원래 입력\n새로 입력 중")
        #expect(FanoutMergePolicy.restoredDraftOnFailure(currentDraft: "", savedDraft: "", sentPrompt: "첨부한 파일을 봐 주세요.") == "")
        #expect(FanoutMergePolicy.restoredDraftOnFailure(currentDraft: "새 메모", savedDraft: "", sentPrompt: "첨부한 파일을 봐 주세요.") == "새 메모")

        // Protected-branch merge gating (including full refs)
        #expect(FanoutMergePolicy.isProtectedBranch("main") == true)
        #expect(FanoutMergePolicy.isProtectedBranch("origin/master") == true)
        #expect(FanoutMergePolicy.isProtectedBranch("refs/heads/main") == true)
        #expect(FanoutMergePolicy.isProtectedBranch("refs/remotes/origin/main") == true)
        #expect(FanoutMergePolicy.isProtectedBranch(nil) == true)
        #expect(FanoutMergePolicy.isProtectedBranch("feat/review-loop") == false)
        #expect(FanoutMergePolicy.canProceedWithMerge(baseRef: "main", allowProtected: false) == false)
        #expect(FanoutMergePolicy.canProceedWithMerge(baseRef: "main", allowProtected: true) == true)
        #expect(FanoutMergePolicy.canProceedWithMerge(baseRef: "feat/review-loop", allowProtected: false) == true)

        // DevFanoutGroup.needsAttention & FanoutMergePolicy.visibleFanouts cap settled groups
        let runningGroup = DevFanoutGroup(id: "g-run", status: "running")
        let readyOpenGroup = DevFanoutGroup(id: "g-ready", status: "ready")
        let readyPickedGroup = DevFanoutGroup(id: "g-ready-w", status: "ready", winnerSessionId: "studio:1")
        let pickedGroup = DevFanoutGroup(id: "g-picked", status: "picked", winnerSessionId: "studio:1")
        let merged1 = DevFanoutGroup(id: "g-merged-1", status: "merged", winnerSessionId: "studio:2")
        let merged2 = DevFanoutGroup(id: "g-merged-2", status: "merged", winnerSessionId: "studio:3")
        let discardedGroup = DevFanoutGroup(id: "g-disc", status: "discarded")
        #expect(runningGroup.needsAttention == true)
        #expect(readyOpenGroup.needsAttention == true)
        #expect(readyPickedGroup.needsAttention == false)
        #expect(pickedGroup.needsAttention == false)
        #expect(merged1.needsAttention == false)
        #expect(discardedGroup.needsAttention == false)

        let visible1 = FanoutMergePolicy.visibleFanouts([runningGroup, pickedGroup, merged1, merged2, readyOpenGroup, discardedGroup], maxSettled: 1)
        #expect(visible1.map(\.id) == ["g-run", "g-ready", "g-picked"])
        let visible2 = FanoutMergePolicy.visibleFanouts([pickedGroup, merged1, merged2, readyPickedGroup], maxSettled: 2)
        #expect(visible2.map(\.id) == ["g-picked", "g-merged-1"])

        // chipLabel avoids duplicate middle dots for agy models
        let agyModel = DevModel(id: "agy:default", label: "agy · Gemini Neon", vendor: .agy)
        #expect(agyModel.chipLabel == "agy · Gemini Neon")

        // Effective discard keepSessionId passes nil when "전체 정리" deletes the lone un-adopted worktree
        #expect(FanoutMergePolicy.effectiveDiscardKeepSessionId(keepIdForDiscard: "studio:1", discardableOthersCount: 0) == nil)
        #expect(FanoutMergePolicy.effectiveDiscardKeepSessionId(keepIdForDiscard: "studio:1", discardableOthersCount: 2) == "studio:1")

        // Side-by-side width threshold (340pt per column)
        #expect(FanoutMergePolicy.shouldShowSideBySide(availableWidth: 820, variantCount: 3, isRegularOrMac: true) == false)
        #expect(FanoutMergePolicy.shouldShowSideBySide(availableWidth: 1020, variantCount: 3, isRegularOrMac: true) == true)
        #expect(FanoutMergePolicy.shouldShowSideBySide(availableWidth: 700, variantCount: 2, isRegularOrMac: true) == true)
        #expect(FanoutMergePolicy.shouldShowSideBySide(availableWidth: 700, variantCount: 2, isRegularOrMac: false) == false)
    }

    @MainActor
    @Test("DevStore.loadFanouts failure never clobbers main session list dev.error")
    func loadFanoutsFailureDoesNotClobberMainError() async {
        final class FanoutFailProtocol: URLProtocol, @unchecked Sendable {
            override class func canInit(with request: URLRequest) -> Bool { true }
            override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
            override func startLoading() {
                let res = HTTPURLResponse(url: request.url!, statusCode: 500, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
                client?.urlProtocol(self, didReceive: res, cacheStoragePolicy: .notAllowed)
                client?.urlProtocol(self, didLoad: Data(#"{"error":"unsupported"}"#.utf8))
                client?.urlProtocolDidFinishLoading(self)
            }
            override func stopLoading() {}
        }
        let cfg = URLSessionConfiguration.ephemeral
        cfg.protocolClasses = [FanoutFailProtocol.self]
        let api = APIClient(config: ServerConfig(baseURL: URL(string: "http://127.0.0.1:1")!, token: "t", deviceId: "d", deviceName: "d"), session: URLSession(configuration: cfg))
        let store = DevStore(client: { api }, cacheURL: nil)
        store.error = nil
        await store.loadFanouts()
        #expect(store.error == nil)
    }

    @Test("UnifiedDiffParser handles multi-file patches without diff --git headers and deletion lines starting with '-- '")
    func parsesMultiFileWithoutGitHeaderAndDoubleDashDeletion() {
        let patch = """
        --- a/first.sql
        +++ b/first.sql
        @@ -1,2 +1,2 @@
        --- old comment
        +-- new comment
         SELECT 1;
        --- a/second.ts
        +++ b/second.ts
        @@ -1,1 +1,2 @@
         export const a = 1;
        +export const b = 2;
        -- 
        2.45.0
        """
        let files = UnifiedDiffParser.parse(patch)
        #expect(files.count == 2)
        #expect(files[0].displayPath == "first.sql")
        #expect(files[0].hunks[0].lines[0].kind == .deletion)
        #expect(files[0].hunks[0].lines[0].content == "-- old comment")
        #expect(files[1].displayPath == "second.ts")
        #expect(files[1].hunks[0].lines.count == 2)
        #expect(files[1].hunks[0].lines[1].kind == .addition)
    }

    @MainActor
    @Test("DevStore.fanoutDiscard cleans forgotten sessions without over-decrementing total, and gitCommit/gitPush refresh loadDiff")
    func storeFanoutDiscardAndGitLoopSideEffects() async {
        final class SideEffectProtocol: URLProtocol, @unchecked Sendable {
            nonisolated(unsafe) static var diffHits = 0
            nonisolated(unsafe) static var listPhase = 0
            override class func canInit(with request: URLRequest) -> Bool { true }
            override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
            override func startLoading() {
                let url = request.url!
                let path = url.path
                let query = url.query ?? ""
                let payload: String
                if path.contains("/views/devstudio/fanoutDiscard") {
                    Self.listPhase = 1
                    payload = #"{"ok":true,"data":{"discarded":["studio:inlist","studio:detailonly"]}}"#
                } else if path.contains("/views/devstudio/gitCommit") {
                    payload = #"{"ok":true,"data":{"committed":true,"sha":"abc1234","branch":"feat/x"}}"#
                } else if path.contains("/views/devstudio/gitPush") {
                    payload = #"{"ok":true,"data":{"pushed":true,"branch":"feat/x"}}"#
                } else if query.contains("diff=") {
                    Self.diffHits += 1
                    payload = #"{"ok":true,"data":{"patch":"","truncated":false,"files":[],"git":{"branch":"feat/x","clean":true}}}"#
                } else if query.contains("session=studio:detailonly") {
                    payload = #"{"ok":true,"data":{"session":{"id":"studio:detailonly","source":"studio","title":"b","repoName":"r","repoPath":"/x","model":"claude:opus","status":"idle","updatedAt":"2026-12-01T00:00:00.000Z","turnCount":1,"lastLine":"ok","turns":[]}}}"#
                } else if query.contains("fanout=") {
                    payload = #"{"ok":true,"data":{"group":{"id":"f1","status":"discarded"},"variants":[]}}"#
                } else if query.contains("fanouts=") {
                    payload = #"{"ok":true,"data":{"fanouts":[]}}"#
                } else if Self.listPhase == 0 {
                    payload = #"{"ok":true,"data":{"hosts":[],"models":[],"repos":[],"sessions":[{"id":"studio:inlist","source":"studio","title":"a","repoName":"r","repoPath":"/x","model":"claude:opus","status":"idle","updatedAt":"2026-12-01T00:00:00.000Z","turnCount":1,"lastLine":"ok"},{"id":"studio:keep","source":"studio","title":"k","repoName":"r","repoPath":"/x","model":"claude:opus","status":"idle","updatedAt":"2026-12-01T00:00:00.000Z","turnCount":1,"lastLine":"ok"}],"total":2,"counts":{"studio":2}}}"#
                } else {
                    payload = #"{"ok":true,"data":{"hosts":[],"models":[],"repos":[],"sessions":[{"id":"studio:keep","source":"studio","title":"k","repoName":"r","repoPath":"/x","model":"claude:opus","status":"idle","updatedAt":"2026-12-01T00:00:00.000Z","turnCount":1,"lastLine":"ok"}],"total":1,"counts":{"studio":1}}}"#
                }
                let res = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
                client?.urlProtocol(self, didReceive: res, cacheStoragePolicy: .notAllowed)
                client?.urlProtocol(self, didLoad: Data(payload.utf8))
                client?.urlProtocolDidFinishLoading(self)
            }
            override func stopLoading() {}
        }
        SideEffectProtocol.diffHits = 0
        SideEffectProtocol.listPhase = 0
        let cfg = URLSessionConfiguration.ephemeral
        cfg.protocolClasses = [SideEffectProtocol.self]
        let api = APIClient(config: ServerConfig(baseURL: URL(string: "http://127.0.0.1:1")!, token: "t", deviceId: "d", deviceName: "d"), session: URLSession(configuration: cfg))
        let store = DevStore(client: { api }, cacheURL: nil)
        defer { store.stopListStream() }
        await store.reload()
        _ = await store.open("studio:detailonly")
        await store.loadDiff("studio:inlist")
        store.addAnnotation(
            DiffAnnotation(filePath: "a.ts", side: .new, startLine: 1, endLine: 1, codeExcerpt: "+x", comment: "n"),
            to: "studio:inlist"
        )
        #expect(store.total == 2)
        #expect(store.diffs["studio:inlist"] != nil)
        #expect(store.details["studio:detailonly"] != nil)

        let discarded = await store.fanoutDiscard(fanoutId: "f1")
        #expect(discarded == ["studio:inlist", "studio:detailonly"])
        #expect(store.diffs["studio:inlist"] == nil)
        #expect(store.annotations(for: "studio:inlist").isEmpty)
        #expect(store.details["studio:detailonly"] == nil)
        #expect(store.total == 1)

        let hitsBeforeGit = SideEffectProtocol.diffHits
        let commitRes = await store.gitCommit("studio:keep", message: "test commit")
        #expect(commitRes?.committed == true)
        #expect(SideEffectProtocol.diffHits == hitsBeforeGit + 1)

        let pushRes = await store.gitPush("studio:keep")
        #expect(pushRes?.pushed == true)
        #expect(SideEffectProtocol.diffHits == hitsBeforeGit + 2)
    }
}
