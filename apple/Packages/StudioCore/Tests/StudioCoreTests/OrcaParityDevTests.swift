import XCTest
@testable import StudioCore

@MainActor
final class OrcaParityDevTests: XCTestCase {
    let base = #""id":"mac-node/studio:1","host":"mac-node","source":"studio","title":"코디네이터","repoName":"ax-devstudio","repoPath":"/repos/ax-devstudio","model":"claude:opus","updatedAt":"2026-12-10T06:00:00.000Z","turnCount":4,"lastLine":"진행 중""#

    func decodeSession(_ extra: String = "") throws -> DevSession {
        try AXJSON.decoder.decode(DevSession.self, from: Data("{\(base)\(extra)}".utf8))
    }

    func testUsageLimitResumableAndOrchestrationDecode() throws {
        let now = AXJSON.parseDate("2026-12-10T06:00:00.000Z")!
        let s = try decodeSession("""
        ,"status":"idle","resumable":true,"confined":true,
        "usageLimit":{
          "vendor":"claude","model":"claude:opus","kind":"quota","reason":"5시간 사용 한도 도달",
          "hitAt":"2026-12-10T05:55:00.000Z","resetsAt":"2026-12-10T06:25:00.000Z",
          "autoContinue":true,"attempts":1,"maxAttempts":3,
          "fallbackModel":"agy:gemini-4-neon-high","fallbackReason":"대기 25분 이상"
        },
        "orchestration":{
          "runId":"run-42","objective":"토큰 대시보드 구현","status":"running",
          "total":4,"done":2,"active":1,"failed":1,"blocked":0
        }
        """)
        XCTAssertEqual(s.resumable, true)
        XCTAssertEqual(s.confined, true)
        XCTAssertEqual(s.phase(now: now), .rateLimited)
        XCTAssertTrue(s.phase(now: now).isLive)
        XCTAssertEqual(s.phaseLabel(now: now), "한도 대기 · 25분 후")
        XCTAssertEqual(s.usageLimit?.fallbackModel, "agy:gemini-4-neon-high")
        XCTAssertEqual(s.usageLimit?.attempts, 1)
        XCTAssertEqual(s.orchestration?.runId, "run-42")
        XCTAssertEqual(s.orchestration?.progress ?? 0, 0.5, accuracy: 0.001)
        XCTAssertEqual(s.orchestration?.statusLabel, "진행 중")
    }

    func testResumablePhaseLabelAndInterruptedTurnDecode() throws {
        let s = try decodeSession(#","status":"idle","resumable":true,"lastTurnStatus":"stopped""#)
        XCTAssertEqual(s.phase(), .idle)
        XCTAssertEqual(s.phaseLabel(), "중단됨 · 재개 가능")

        let turnJSON = """
        {
          "id":"t1","role":"assistant","model":"claude:opus","text":"부분 응답",
          "at":"2026-12-10T05:59:00.000Z","status":"error","interrupted":true,"aborted":false,
          "usage":{
            "inputTokens":20000,"outputTokens":4000,"cacheReadTokens":80000,
            "cacheWriteTokens":5000,"reasoningTokens":1200,"costUsd":0.18,"estKrw":252,"account":"claude-primary"
          }
        }
        """
        let t = try AXJSON.decoder.decode(DevTurn.self, from: Data(turnJSON.utf8))
        XCTAssertEqual(t.interrupted, true)
        XCTAssertEqual(t.aborted, false)
        XCTAssertEqual(t.usage?.totalTokens, 24000)
        XCTAssertEqual(t.usage?.cacheReadTokens, 80000)
        XCTAssertEqual(t.usage?.reasoningTokens, 1200)
        XCTAssertEqual(t.usage?.estKrw, 252)
        XCTAssertEqual(t.usage?.account, "claude-primary")
        XCTAssertEqual(t.usage?.cacheHitRate ?? 0, 0.8, accuracy: 0.001)
    }

    func testAttentionSnapshotDecodesAndMutatesOptimistically() throws {
        let json = """
        {
          "generatedAt":"2026-12-10T06:00:00.000Z",
          "counts":{"total":2,"urgent":1,"snoozed":1,"byKind":{"permission":1,"interrupted":1}},
          "items":[
            {"id":"permission:s1:p1","kind":"permission","urgent":true,"sessionId":"s1","host":"server","title":"권한 세션","repoName":"ax-devstudio","detail":"권한 승인 대기: git push","at":"2026-12-10T05:59:00.000Z","refId":"p1"},
            {"id":"interrupted:s2","kind":"interrupted","urgent":false,"sessionId":"s2","host":"mac-node","title":"중단 세션","detail":"서버 재시작으로 중단됐어요.","at":"2026-12-10T05:50:00.000Z"}
          ],
          "snoozed":[
            {"id":"error:s3","kind":"error","urgent":false,"sessionId":"s3","title":"미룬 오류","detail":"실패","at":"2026-12-10T04:00:00.000Z","snoozedUntil":"2026-12-10T08:00:00.000Z"}
          ]
        }
        """
        let snap = try AXJSON.decoder.decode(DevAttentionSnapshot.self, from: Data(json.utf8))
        XCTAssertEqual(snap.counts.total, 2)
        XCTAssertEqual(snap.counts.urgent, 1)
        XCTAssertEqual(snap.counts.snoozed, 1)
        XCTAssertEqual(snap.items.first?.kind, .permission)
        XCTAssertEqual(snap.items.first?.itemAtString, "2026-12-10T05:59:00.000Z")

        let dev = DevStore(client: { nil })
        dev.attention = snap
        dev.applyLocalAttentionChange(id: "interrupted:s2", snoozedUntil: Date.now.addingTimeInterval(3600), dismiss: false)
        XCTAssertEqual(dev.attention?.items.count, 1)
        XCTAssertEqual(dev.attention?.snoozed.count, 2)
        XCTAssertEqual(dev.attention?.counts.total, 1)

        dev.applyLocalAttentionUnsnooze(id: "interrupted:s2")
        XCTAssertEqual(dev.attention?.items.count, 2)
        XCTAssertEqual(dev.attention?.snoozed.count, 1)

        dev.applyLocalAttentionChange(id: "interrupted:s2", snoozedUntil: nil, dismiss: true)
        XCTAssertEqual(dev.attention?.items.count, 1)
        XCTAssertEqual(dev.attention?.snoozed.count, 1)
    }

    func testAttentionSynthesizesFallbackOnOldServer() throws {
        let now = AXJSON.parseDate("2026-12-10T06:00:00.000Z")!
        let s1 = try AXJSON.decoder.decode(DevSession.self, from: Data(#"{"id":"s1","title":"A","status":"running","updatedAt":"2026-12-10T05:59:00.000Z","waiting":{"kind":"permission","id":"p1","title":"rm","count":1}}"#.utf8))
        let s2 = try AXJSON.decoder.decode(DevSession.self, from: Data(#"{"id":"s2","title":"B","status":"idle","updatedAt":"2026-12-10T05:55:00.000Z","resumable":true}"#.utf8))
        let snap = DevAttentionSnapshot.synthesize(from: [s2, s1], now: now)
        XCTAssertEqual(snap.items.map(\.kind), [.permission, .interrupted])
        XCTAssertEqual(snap.counts.urgent, 1)
        XCTAssertEqual(snap.counts.total, 2)
    }

    func testFleetStatsAndOrchestrationGroups() throws {
        let now = AXJSON.parseDate("2026-12-10T06:00:00.000Z")!
        let hosts = [
            DevHost(id: "server", label: "서버 맥", online: true),
            DevHost(id: "mac-node", label: "개발 맥", online: false),
        ]
        let coord = try AXJSON.decoder.decode(DevSession.self, from: Data("""
        {"id":"c1","host":"server","title":"메인 코디네이터","status":"running","updatedAt":"2026-12-10T05:59:00.000Z",
         "orchestration":{"runId":"r1","objective":"리팩터링","status":"running","total":2,"done":1,"active":1,"failed":0,"blocked":0}}
        """.utf8))
        let worker = try AXJSON.decoder.decode(DevSession.self, from: Data("""
        {"id":"w1","host":"server","parentId":"c1","title":"워커 1","status":"idle","updatedAt":"2026-12-10T05:58:00.000Z","resumable":true}
        """.utf8))
        let archived = try AXJSON.decoder.decode(DevSession.self, from: Data("""
        {"id":"a1","host":"mac-node","title":"보관됨","status":"error","updatedAt":"2026-12-10T05:00:00.000Z"}
        """.utf8))

        let stats = DevFleetStats.compute(hosts: hosts, sessions: [coord, worker, archived], attention: nil, archived: ["a1"], now: now)
        XCTAssertEqual(stats.onlineHosts, 1)
        XCTAssertEqual(stats.totalHosts, 2)
        XCTAssertEqual(stats.totalSessions, 2)
        XCTAssertEqual(stats.working, 1)
        XCTAssertEqual(stats.resumable, 1)
        XCTAssertEqual(stats.activeOrchestrations, 1)
        XCTAssertEqual(stats.hostStats.first { $0.id == "server" }?.working, 1)

        let groups = DevOrchestrationGroup.build(from: [coord, worker, archived], archived: ["a1"])
        XCTAssertEqual(groups.count, 1)
        XCTAssertEqual(groups[0].coordinator.id, "c1")
        XCTAssertEqual(groups[0].workers.map(\.id), ["w1"])
        XCTAssertTrue(groups[0].isRunning)
    }

    func testPruneWorktreesDecodes() throws {
        let json = #"{"removed":["/repo/.ax-worktrees/old-1"],"skipped":[{"path":"/repo/.ax-worktrees/wip","reason":"dirty"}]}"#
        let res = try AXJSON.decoder.decode(DevPruneWorktreesResult.self, from: Data(json.utf8))
        XCTAssertEqual(res.removed, ["/repo/.ax-worktrees/old-1"])
        XCTAssertEqual(res.skipped.first?.reasonLabel, "커밋 안 된 변경 있음")
    }

    func testOrchestrationTasksDecodeAndBackwardCompat() throws {
        // Old server payload without `tasks` stays valid
        let legacy = try decodeSession("""
        ,"status":"running","orchestration":{
          "runId":"r-old","objective":"레거시","status":"running","total":2,"done":1,"active":1,"failed":0,"blocked":0
        }
        """)
        XCTAssertEqual(legacy.orchestration?.tasks, [])

        // Phase 5 payload with per-task DAG details (deps, attempts, workerSessionId, error)
        let rich = try decodeSession("""
        ,"status":"running","orchestration":{
          "runId":"r-new","objective":"Phase 5 DAG","status":"running","total":3,"done":1,"active":1,"failed":1,"blocked":0,
          "tasks":[
            {"id":"t1","title":"API 설계","status":"completed","attempts":0,"maxAttempts":3,"deps":[],"workerSessionId":"mac-node/studio:w1","branch":"ax/api"},
            {"id":"t2","title":"UI 구현","status":"dispatched","attempts":1,"maxAttempts":3,"deps":["t1"],"workerSessionId":"mac-node/studio:w2","model":"claude:opus"},
            {"id":"t3","title":"통합 테스트","status":"failed","attempts":3,"maxAttempts":3,"deps":["t1","t2"],"error":"test timeout after 3 retries"}
          ]
        }
        """)
        let tasks = try XCTUnwrap(rich.orchestration?.tasks)
        XCTAssertEqual(tasks.count, 3)
        XCTAssertEqual(tasks[0].statusLabel, "완료")
        XCTAssertEqual(tasks[0].statusIcon, "checkmark.circle.fill")
        XCTAssertTrue(tasks[0].isCompleted)
        XCTAssertFalse(tasks[0].isActive)
        XCTAssertNil(tasks[0].retryLabel)
        XCTAssertNil(tasks[0].depsLabel)
        XCTAssertEqual(tasks[0].workerSessionId, "mac-node/studio:w1")
        XCTAssertEqual(tasks[0].normalizedWorkerSessionId, "mac-node/studio:w1")
        XCTAssertEqual(tasks[0].branch, "ax/api")

        XCTAssertEqual(tasks[1].statusLabel, "실행 중")
        XCTAssertEqual(tasks[1].statusIcon, "bolt.circle.fill")
        XCTAssertTrue(tasks[1].isActive)
        XCTAssertEqual(tasks[1].retryLabel, "재시도 1/3")
        XCTAssertEqual(tasks[1].depsLabel, "의존: t1")
        XCTAssertTrue(tasks[1].hasRetries)
        XCTAssertEqual(tasks[1].model, "claude:opus")

        XCTAssertEqual(tasks[2].statusLabel, "실패")
        XCTAssertEqual(tasks[2].statusIcon, "xmark.circle.fill")
        XCTAssertTrue(tasks[2].isFailed)
        XCTAssertEqual(tasks[2].retryLabel, "실패 3/3")
        XCTAssertEqual(tasks[2].depsLabel, "의존: t1, t2")
        XCTAssertEqual(tasks[2].error, "test timeout after 3 retries")

        // Encode → decode round-trip preserves tasks
        let encoded = try AXJSON.encoder.encode(rich.orchestration)
        let roundTripped = try AXJSON.decoder.decode(DevOrchestrationSummary.self, from: encoded)
        XCTAssertEqual(roundTripped.tasks, tasks)
    }

    func testOrchestrationTaskEdgeCasesAndDuplicateWorkerIndex() throws {
        // Malformed types, missing fields, unknown status, and maxAttempts == 0 degrade gracefully
        let edgeJson = """
        [
          {},
          {"id":"t-empty-status","status":"   "},
          {"id":"t-bad","attempts":"x","maxAttempts":0,"deps":123,"workerSessionId":"","status":"cancelled"},
          {"id":"t-ready","title":"대기 해제","status":"ready","attempts":2,"maxAttempts":0},
          {"id":"t-blocked","title":"후속","status":"blocked","attempts":2,"maxAttempts":0}
        ]
        """
        let decoded = try AXJSON.decoder.decode([DevOrchestrationTask].self, from: Data(edgeJson.utf8))
        XCTAssertEqual(decoded.count, 5)
        XCTAssertEqual(decoded[0].id, "")
        XCTAssertEqual(decoded[0].status, "pending")
        XCTAssertEqual(decoded[0].statusLabel, "대기")
        XCTAssertEqual(decoded[0].statusIcon, "clock")
        XCTAssertEqual(decoded[0].attempts, 0)
        XCTAssertEqual(decoded[0].maxAttempts, 3)

        XCTAssertEqual(decoded[1].status, "pending")
        XCTAssertEqual(decoded[1].statusLabel, "대기")

        XCTAssertEqual(decoded[2].attempts, 0)
        XCTAssertEqual(decoded[2].deps, [])
        XCTAssertNil(decoded[2].normalizedWorkerSessionId)
        XCTAssertEqual(decoded[2].statusLabel, "cancelled")

        XCTAssertEqual(decoded[3].statusLabel, "준비")
        XCTAssertTrue(decoded[3].isActive)
        XCTAssertEqual(decoded[3].retryLabel, "재시도 2")

        XCTAssertEqual(decoded[4].statusLabel, "차단")
        XCTAssertTrue(decoded[4].isBlocked)
        XCTAssertEqual(decoded[4].retryLabel, "재시도 2")

        let failedZeroMax = DevOrchestrationTask(id: "t-f", title: "실패", status: "failed", attempts: 2, maxAttempts: 0)
        XCTAssertEqual(failedZeroMax.retryLabel, "실패 2")

        // Whitespace-only workerSessionId and deps are filtered out cleanly
        let wsTask = DevOrchestrationTask(id: "t-ws", title: "공백", status: "pending", deps: ["  ", "t1", ""], workerSessionId: "   \n ")
        XCTAssertNil(wsTask.normalizedWorkerSessionId)
        XCTAssertEqual(wsTask.depsLabel, "의존: t1")
        let blankDepsTask = DevOrchestrationTask(id: "t-bd", title: "빈 의존", status: "pending", deps: ["", "  "])
        XCTAssertNil(blankDepsTask.depsLabel)

        // Duplicate worker session IDs must not trap when indexing for card lookup
        var w1a = try decodeSession(#","status":"running""#)
        w1a.id = "w1"; w1a.title = "첫 번째"
        var w1b = try decodeSession(#","status":"idle""#)
        w1b.id = "w1"; w1b.title = "중복"
        var w2 = try decodeSession(#","status":"idle""#)
        w2.id = "w2"; w2.title = "미추적 워커"
        let map = DevOrchestrationGroup.indexWorkers([w1a, w1b])
        XCTAssertEqual(map.count, 1)
        XCTAssertEqual(map["w1"]?.title, "첫 번째")

        // untrackedWorkers excludes workers linked by tasks and ignores blank workerSessionId
        let trackedTasks = [
            DevOrchestrationTask(id: "t1", title: "A", status: "dispatched", workerSessionId: "w1"),
            DevOrchestrationTask(id: "t2", title: "B", status: "pending", workerSessionId: "  "),
        ]
        XCTAssertEqual(DevOrchestrationGroup.untrackedWorkers(tasks: trackedTasks, workers: [w1a, w2]).map(\.id), ["w2"])
        XCTAssertEqual(DevOrchestrationGroup.untrackedWorkers(tasks: [], workers: [w1a, w2]).map(\.id), ["w1", "w2"])
    }
}
