import XCTest
@testable import StudioCore

final class UsageTelemetryTests: XCTestCase {
    func testPhase2UsageReportDecodesAllFields() throws {
        let json = """
        {
          "period":"7d",
          "since":"2026-12-03T15:00:00.000Z",
          "until":"2026-12-10T06:00:00.000Z",
          "currency":"KRW",
          "totals":{"calls":52,"failures":0,"failureRate":0,"costKrw":0,"costUsd":0,"estKrw":3723,"inputTokens":596585,"outputTokens":252393},
          "byModel":[{"providerId":"google","model":"gemini-3.1-pro-preview","calls":21,"failures":0,"costKrw":0,"estKrw":2618,"inputTokens":300000,"outputTokens":132123,"subscription":true}],
          "byPurpose":[{"purpose":"classify.batch","calls":16,"failures":0,"costKrw":0,"estKrw":1681}],
          "byBot":[{"botId":"latte","name":"라떼","calls":25,"failures":0,"costKrw":0,"estKrw":1200}],
          "byErrorKind":[{"errorKind":"rate_limit","count":2}],
          "daily":[{"date":"2026-12-09","calls":20,"failures":1,"estKrw":2100},{"date":"2026-12-10","calls":40,"failures":0,"estKrw":4213}],
          "windows":{
            "today":{"since":"2026-12-09T15:00:00.000Z","calls":60,"failures":1,"llmCalls":52,"devStudioTurns":9,"inputTokens":850000,"outputTokens":290000,"cacheReadTokens":520000,"cacheWriteTokens":45000,"totalTokens":1140000,"costKrw":0,"costUsd":1.85,"estKrw":6313},
            "last7d":{"since":"2026-12-03T15:00:00.000Z","calls":400,"failures":5,"llmCalls":340,"devStudioTurns":65,"inputTokens":5000000,"outputTokens":1200000,"cacheReadTokens":3100000,"cacheWriteTokens":200000,"totalTokens":6200000,"costKrw":0,"costUsd":12.4,"estKrw":42000},
            "last30d":{"since":"2026-11-10T15:00:00.000Z","calls":1500,"failures":12,"llmCalls":1200,"devStudioTurns":312,"inputTokens":18000000,"outputTokens":4000000,"cacheReadTokens":11000000,"cacheWriteTokens":600000,"totalTokens":22000000,"costKrw":0,"costUsd":45.0,"estKrw":155000}
          },
          "combinedTotals":{
            "calls":60,"failures":1,"failureRate":0.0164,"llmCalls":52,"devStudioTurns":9,
            "inputTokens":850000,"outputTokens":290000,"cacheReadTokens":520000,"cacheWriteTokens":45000,
            "totalTokens":1140000,"cacheHitRate":0.6118,"costKrw":0,"costUsd":1.85,"estKrw":6313
          },
          "byProvider":[
            {"providerId":"anthropic","calls":20,"failures":1,"inputTokens":400000,"outputTokens":80000,"cacheReadTokens":310000,"cacheWriteTokens":35000,"totalTokens":480000,"costKrw":0,"costUsd":1.2,"estKrw":3400,"sources":["llm","dev-studio"]}
          ],
          "byAccount":[
            {
              "account":"claude-primary","vendor":"claude","providerId":"anthropic","label":"Claude Pro/Max (1)",
              "status":"allowed","blocked":null,"headroom":1.45,"calls":12,"failures":0,
              "inputTokens":240000,"outputTokens":42000,"cacheReadTokens":190000,"cacheWriteTokens":20000,"totalTokens":282000,
              "costKrw":0,"costUsd":0.72,"estKrw":1820,
              "fiveHour":{"utilization":0.62,"usedPercent":62,"resetsAt":"2026-12-10T09:00:00.000Z","ratePerHour":0.14,"etaThreshold":"2026-12-10T07:38:00.000Z","etaFull":"2026-12-10T08:42:00.000Z","alert":"approaching"},
              "sevenDay":{"utilization":0.31,"usedPercent":31,"resetsAt":"2026-12-15T00:00:00.000Z","ratePerHour":0.01,"etaThreshold":null,"etaFull":null,"alert":"none"},
              "mostConstrained":{"window":"five_hour","utilization":0.62,"usedPercent":62,"resetsAt":"2026-12-10T09:00:00.000Z","ratePerHour":0.14,"etaThreshold":"2026-12-10T07:38:00.000Z","etaFull":"2026-12-10T08:42:00.000Z","alert":"approaching"},
              "lastReadingAt":"2026-12-10T05:59:00.000Z"
            }
          ],
          "bySession":[
            {"sessionId":"mac-node/studio:abc","host":"mac-node","title":"Usage dashboard","repoName":"ax-devstudio","worktree":true,"botId":"team:eng","botName":"개발팀","taskId":"bw-1","vendor":"claude","model":"claude:opus","turns":5,"failures":0,"inputTokens":120000,"outputTokens":14000,"cacheReadTokens":95000,"cacheWriteTokens":8000,"totalTokens":134000,"costUsd":0.41,"estKrw":574,"lastAt":"2026-12-10T05:58:00.000Z"}
          ],
          "byTask":[
            {"taskId":"bw-1","kind":"bot_work","title":"사용량 대시보드","botId":"team:eng","botName":"개발팀","calls":5,"failures":0,"inputTokens":120000,"outputTokens":14000,"totalTokens":134000,"costUsd":0.41,"estKrw":574}
          ],
          "burnRate":{
            "tokensPerHour1h":185000,"tokensPerHour24h":74000,"estKrwPerHour":610,"estKrwPerDay":5400,"projectedMonthEstKrw":162000,
            "accounts":[{"account":"claude-primary","vendor":"claude","window":"five_hour","usedPercent":62,"ratePerHourPct":14.0,"projectedThresholdAt":"2026-12-10T07:38:00.000Z","projectedFullAt":"2026-12-10T08:42:00.000Z","resetsAt":"2026-12-10T09:00:00.000Z","alert":"approaching"}],
            "backpressure":{"level":"tight","reasons":["claude-primary 5h 62%"],"deferredJobs":["digest.nightly"]}
          },
          "anomalies":[
            {"id":"token_spike:2026-12-10:6","kind":"token_spike","severity":"warn","subject":"fleet","summary":"최근 1시간 토큰 사용량이 평소의 3.8배로 급증했어요.","detectedAt":"2026-12-10T06:00:00.000Z","recommendedAction":"상위 소비 세션을 확인해 주세요."}
          ]
        }
        """
        let j = try JSONDecoder().decode(JSONValue.self, from: Data(json.utf8))
        let r = UsageReport(j) { $0 == "classify.batch" ? "자동 분류" : nil }
        XCTAssertEqual(r.period, "7d")
        XCTAssertEqual(r.calls, 60)
        XCTAssertEqual(r.devStudioTurns, 9)
        XCTAssertEqual(r.totalTokens, 1_140_000)
        XCTAssertEqual(r.cacheHitRate ?? 0, 0.6118, accuracy: 0.0001)
        XCTAssertEqual(r.todayWindow?.devStudioTurns, 9)
        XCTAssertEqual(r.last7dWindow?.estKrw, 42000)
        XCTAssertEqual(r.last30dWindow?.totalTokens, 22_000_000)
        XCTAssertEqual(r.byProvider.first?.sources, ["llm", "dev-studio"])
        XCTAssertEqual(r.byAccount.first?.fiveHour?.usedPercent, 62)
        XCTAssertEqual(r.byAccount.first?.mostConstrained?.isAtRisk, true)
        XCTAssertEqual(r.byPurpose.first?.name, "자동 분류")
        XCTAssertEqual(r.bySession.first?.compactBadge, "134k · ₩574")
        XCTAssertEqual(r.sessionMap["mac-node/studio:abc"]?.repoName, "ax-devstudio")
        XCTAssertEqual(r.byTask.first?.kindLabel, "봇 개발")
        XCTAssertEqual(r.burnRate?.backpressureLabel, "여유 적음")
        XCTAssertEqual(r.burnRate?.deferredJobs, ["digest.nightly"])
        XCTAssertEqual(r.anomalies.count, 1)
        XCTAssertEqual(r.anomalies.first?.kindLabel, "토큰 급증")
    }

    func testV1LegacyUsagePayloadStillDecodesCleanly() throws {
        let legacy = #"{"period":"day","totals":{"calls":12,"failures":1,"costKrw":150,"estKrw":900,"inputTokens":12000,"outputTokens":3000},"byModel":[],"byPurpose":[],"byBot":[],"daily":[]}"#
        let j = try JSONDecoder().decode(JSONValue.self, from: Data(legacy.utf8))
        let r = UsageReport(j)
        XCTAssertEqual(r.calls, 12)
        XCTAssertEqual(r.failures, 1)
        XCTAssertEqual(r.totalTokens, 15000)
        XCTAssertNil(r.burnRate)
        XCTAssertTrue(r.anomalies.isEmpty)
        XCTAssertTrue(r.byAccount.isEmpty)
    }

    func testSpendingAIUsageAndFormatters() throws {
        let j = try JSONDecoder().decode(JSONValue.self, from: Data(#"{"monthEstKrw":84500,"monthActualKrw":0,"monthTokens":14200000,"projectedMonthEstKrw":169000,"subscriptionPlansUsd":420,"accountsAtRisk":1}"#.utf8))
        let ai = SpendingAIUsage(j)
        XCTAssertEqual(ai?.monthEstKrw, 84500)
        XCTAssertEqual(ai?.accountsAtRisk, 1)
        XCTAssertNil(SpendingAIUsage(.null))

        XCTAssertEqual(UsageFormat.compactTokens(1_420_000), "1.4M")
        XCTAssertEqual(UsageFormat.compactTokens(185_000), "185k")
        XCTAssertEqual(UsageFormat.compactTokens(1_500), "1.5k")
        XCTAssertEqual(UsageFormat.compactTokens(950), "950")
        XCTAssertEqual(UsageFormat.krw(12345), "₩12,345")

        let now = Date(timeIntervalSince1970: 1_700_000_000)
        XCTAssertEqual(UsageFormat.etaLabel(to: now.addingTimeInterval(30), now: now), "곧")
        XCTAssertEqual(UsageFormat.etaLabel(to: now.addingTimeInterval(45 * 60), now: now), "약 45분 후")
        XCTAssertEqual(UsageFormat.etaLabel(to: now.addingTimeInterval(130 * 60), now: now), "약 2시간 10분 후")
    }

    func testMultiProviderUsageDecoding() throws {
        let usageJson = """
        {
          "period":"day",
          "totals":{"calls":9,"failures":0,"costKrw":15,"estKrw":60,"inputTokens":50000,"outputTokens":6000},
          "byProvider":[
            {"providerId":"deepseek","calls":2,"failures":0,"inputTokens":10000,"outputTokens":1000,"cacheReadTokens":6000,"totalTokens":11000,"costKrw":3,"costUsd":0.002,"estKrw":3,"sources":["llm"]},
            {"providerId":"Moonshot","calls":1,"failures":0,"inputTokens":5000,"outputTokens":1000,"cacheReadTokens":2000,"totalTokens":6000,"costKrw":12,"costUsd":0.008,"estKrw":12,"sources":["llm"]},
            {"providerId":"opencode","calls":2,"failures":0,"inputTokens":15000,"outputTokens":2000,"cacheReadTokens":0,"totalTokens":17000,"costKrw":0,"costUsd":0,"estKrw":25,"sources":["dev-studio"]},
            {"providerId":"grok","calls":1,"failures":0,"inputTokens":5000,"outputTokens":500,"cacheReadTokens":0,"totalTokens":5500,"costKrw":0,"costUsd":0,"estKrw":5,"sources":["dev-studio"]},
            {"providerId":"cursor","calls":1,"failures":0,"inputTokens":5000,"outputTokens":500,"cacheReadTokens":0,"totalTokens":5500,"costKrw":0,"costUsd":0,"estKrw":5,"sources":["dev-studio"]},
            {"providerId":"copilot","calls":1,"failures":0,"inputTokens":5000,"outputTokens":500,"cacheReadTokens":0,"totalTokens":5500,"costKrw":0,"costUsd":0,"estKrw":5,"sources":["dev-studio"]},
            {"providerId":"qwen","calls":1,"failures":0,"inputTokens":5000,"outputTokens":500,"cacheReadTokens":0,"totalTokens":5500,"costKrw":0,"costUsd":0,"estKrw":5,"sources":["dev-studio"]},
            {"providerId":"unknown-lab","calls":1,"failures":0,"inputTokens":1000,"outputTokens":100,"cacheReadTokens":0,"totalTokens":1100,"costKrw":0,"costUsd":0,"estKrw":0,"sources":["llm"]}
          ],
          "byAccount":[
            {"account":"deepseek-api","vendor":"deepseek","providerId":"deepseek","label":"DeepSeek API","calls":2,"failures":0,"inputTokens":10000,"outputTokens":1000,"totalTokens":11000,"costKrw":3,"estKrw":3},
            {"account":"kimi-api","vendor":"moonshot","providerId":"kimi","label":"Moonshot Kimi API","calls":1,"failures":0,"inputTokens":5000,"outputTokens":1000,"totalTokens":6000,"costKrw":12,"estKrw":12},
            {"account":"opencode-cli","vendor":"opencode-go","providerId":"opencode","label":"OpenCode CLI","calls":2,"failures":0,"inputTokens":15000,"outputTokens":2000,"totalTokens":17000,"costKrw":0,"estKrw":25}
          ],
          "bySession":[
            {"sessionId":"s-oc","vendor":"opencode-go","model":"deepseek-v4-pro","turns":3,"failures":0,"inputTokens":8000,"outputTokens":1000,"totalTokens":9000,"costUsd":0,"estKrw":10},
            {"sessionId":"s-agy","vendor":"antigravity","model":"kimi-k2","turns":2,"failures":0,"inputTokens":4000,"outputTokens":500,"totalTokens":4500,"costUsd":0,"estKrw":5}
          ],
          "byModel":[],"byPurpose":[],"byBot":[],"daily":[]
        }
        """
        let j = try JSONDecoder().decode(JSONValue.self, from: Data(usageJson.utf8))
        let r = UsageReport(j)
        XCTAssertEqual(r.byProvider.map(\.vendor), [.deepseek, .kimi, .opencode, .grok, .cursor, .copilot, .qwen, nil])
        XCTAssertEqual(r.byProvider.map(\.label), ["DeepSeek", "Kimi (Moonshot)", "OpenCode", "Grok (xAI)", "Cursor", "GitHub Copilot", "Qwen", "unknown-lab"])
        XCTAssertEqual(r.byAccount.map(\.resolvedVendor), [.deepseek, .kimi, .opencode])
        XCTAssertEqual(r.bySession.map(\.resolvedVendor), [.opencode, .agy])

        // Missing "vendor" key falls back to providerId / account / model (never masked by a hardcoded "claude" default).
        let missingVendorJson = """
        {
          "byAccount":[
            {"account":"deepseek-api","providerId":"deepseek","label":"DeepSeek API","calls":1,"failures":0,"inputTokens":100,"outputTokens":20,"totalTokens":120,"costKrw":1,"estKrw":1},
            {"account":"kimi-api","label":"Kimi","calls":1,"failures":0,"inputTokens":100,"outputTokens":20,"totalTokens":120,"costKrw":1,"estKrw":1},
            {"account":"unknown-acct","label":"Unknown","calls":1,"failures":0,"inputTokens":100,"outputTokens":20,"totalTokens":120,"costKrw":0,"estKrw":0}
          ],
          "bySession":[
            {"sessionId":"s-ds","model":"deepseek:deepseek-chat","turns":1,"failures":0,"inputTokens":100,"outputTokens":20,"totalTokens":120,"costUsd":0,"estKrw":1},
            {"sessionId":"s-oc-mv","model":"opencode:opencode-go/deepseek-v4-pro","turns":1,"failures":0,"inputTokens":100,"outputTokens":20,"totalTokens":120,"costUsd":0,"estKrw":1},
            {"sessionId":"s-unknown","model":"custom-local-llm","turns":1,"failures":0,"inputTokens":100,"outputTokens":20,"totalTokens":120,"costUsd":0,"estKrw":0}
          ],
          "burnRate":{
            "tokensPerHour1h":1000,"tokensPerHour24h":500,"estKrwPerHour":10,"estKrwPerDay":200,"projectedMonthEstKrw":6000,
            "accounts":[
              {"account":"deepseek-api","window":"five_hour","usedPercent":40,"alert":"none"},
              {"account":"unknown-acct","window":"five_hour","usedPercent":10,"alert":"none"}
            ]
          }
        }
        """
        let mv = UsageReport(try JSONDecoder().decode(JSONValue.self, from: Data(missingVendorJson.utf8)))
        XCTAssertEqual(mv.byAccount.map(\.matchedVendor), [.deepseek, .kimi, nil])
        XCTAssertEqual(mv.byAccount.map(\.resolvedVendor), [.deepseek, .kimi, .claude])
        XCTAssertEqual(mv.bySession.map(\.matchedVendor), [.deepseek, .opencode, nil])
        XCTAssertEqual(mv.bySession.map(\.resolvedVendor), [.deepseek, .opencode, .claude])
        XCTAssertEqual(mv.burnRate?.accounts.map(\.resolvedVendor), [.deepseek, nil])
    }
}
