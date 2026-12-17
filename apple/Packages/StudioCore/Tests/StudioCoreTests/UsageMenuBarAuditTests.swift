import XCTest
@testable import StudioCore

final class UsageMenuBarAuditTests: XCTestCase {
    private let now = Date(timeIntervalSince1970: 1_796_902_000)

    private func decodeReport(_ json: String) throws -> UsageReport {
        UsageReport(try AXJSON.decoder.decode(JSONValue.self, from: Data(json.utf8)))
    }

    // MARK: - 1. Expired windows & windows[] in UsageStatusBarSnapshot + Live SSE rounding

    func testStatusBarClearsExpiredServerWindowAndBlock() throws {
        let past = ISO8601DateFormatter().string(from: now.addingTimeInterval(-300))
        let report = try decodeReport("""
        {"period":"day","byAccount":[
          {"account":"codex-cli","vendor":"codex","providerId":"openai","label":"Codex","blocked":"status","status":"rejected",
           "sevenDay":{"kind":"30d","label":"30일","windowDurationMins":43200,"usedPercent":100,"resetsAt":"\(past)","alert":"blocked"},
           "windows":[{"kind":"30d","label":"30일","windowDurationMins":43200,"usedPercent":100,"resetsAt":"\(past)","alert":"blocked"}],
           "blockInfo":{"blocked":true,"reason":"30일 한도 100% 소진","resetsAt":"\(past)","kind":"window_exhausted","windowKind":"30d"}}
        ]}
        """)
        let bar = UsageStatusBarSnapshot.build(report: report, now: now)
        let item = try XCTUnwrap(bar.items.first)
        XCTAssertFalse(item.isBlocked, "Expired window block must clear on clock tick for MenuBar & LiveActivity")
        XCTAssertEqual(item.usedPercent, 0)
        XCTAssertEqual(item.level, .ok)
        XCTAssertEqual(item.windowLabel, "30일")
        XCTAssertFalse(bar.hasCritical)
        XCTAssertFalse(bar.hasLimitWarning)
    }

    func testStatusBarReadsWindowsArrayWhenLegacySlotsAbsent() throws {
        let future = ISO8601DateFormatter().string(from: now.addingTimeInterval(86_400))
        let report = try decodeReport("""
        {"period":"day","byAccount":[
          {"account":"codex-cli","vendor":"codex","providerId":"openai","label":"Codex",
           "windows":[{"kind":"30d","label":"30일","windowDurationMins":43200,"usedPercent":88,"resetsAt":"\(future)","alert":"approaching"}]}
        ]}
        """)
        let bar = UsageStatusBarSnapshot.build(report: report, now: now)
        let item = try XCTUnwrap(bar.items.first)
        XCTAssertEqual(item.usedPercent, 88)
        XCTAssertEqual(item.windowLabel, "30일")
        XCTAssertEqual(item.level, .warning)
    }

    func testStatusBarRoundsLiveReadingPercent() {
        let reading = DevLiveRateLimitReading(
            vendor: .claude,
            account: "claude-main",
            status: "allowed",
            fiveHour: DevRateLimitWindowReading(utilization: 0.896, resetsAt: now.addingTimeInterval(1800)),
            at: now.addingTimeInterval(-10)
        )
        let bar = UsageStatusBarSnapshot.build(report: nil, liveReadings: [reading.key: reading], now: now)
        XCTAssertEqual(bar.items.first?.usedPercent, 90)
    }

    // MARK: - 2. DevStore.usageStatusBar prefers fresher daily report over older 7d snapshot

    @MainActor
    func testDevStoreUsageStatusBarPrefersFresherDailyReport() throws {
        let store = DevStore(client: { nil })
        let future = ISO8601DateFormatter().string(from: now.addingTimeInterval(3600))
        let old7d = try decodeReport("""
        {"period":"7d","byAccount":[
          {"account":"claude-main","vendor":"claude","label":"Claude",
           "fiveHour":{"usedPercent":95,"window":"five_hour","resetsAt":"\(future)","alert":"over"}}
        ]}
        """)
        let freshDay = try decodeReport("""
        {"period":"day","byAccount":[
          {"account":"claude-main","vendor":"claude","label":"Claude",
           "fiveHour":{"usedPercent":22,"window":"five_hour","resetsAt":"\(future)","alert":"none"}}
        ]}
        """)

        store.cacheUsageReport(old7d, for: "7d", now: now.addingTimeInterval(-120))
        XCTAssertEqual(store.usageStatusBar(now: now).tightest?.usedPercent, 95)

        store.ingestDailyUsageReport(freshDay, now: now)
        XCTAssertEqual(store.usageStatusBar(now: now).tightest?.usedPercent, 22)
    }

    @MainActor
    func testFailedAndCancelled7dRefetchNeverRevivesStale7dSnapshotOverFreshDaily() async throws {
        let future = ISO8601DateFormatter().string(from: now.addingTimeInterval(3600))
        let stale7d = try decodeReport("""
        {"period":"7d","byAccount":[
          {"account":"claude-main","vendor":"claude","label":"Claude",
           "fiveHour":{"usedPercent":95,"window":"five_hour","resetsAt":"\(future)","alert":"over"}}
        ]}
        """)
        let freshDay = try decodeReport("""
        {"period":"day","byAccount":[
          {"account":"claude-main","vendor":"claude","label":"Claude",
           "fiveHour":{"usedPercent":22,"window":"five_hour","resetsAt":"\(future)","alert":"none"}}
        ]}
        """)

        // 1) Failed 7d refetch (HTTP 500) must not bump snapshot freshness or revive 95% over 22%.
        let failCfg = URLSessionConfiguration.ephemeral
        failCfg.protocolClasses = [Failing7dUsageStubProtocol.self]
        let failClient = APIClient(
            config: ServerConfig(baseURL: URL(string: "http://127.0.0.1:1")!, token: "t", deviceId: "d", deviceName: "dev"),
            session: URLSession(configuration: failCfg)
        )
        let failStore = DevStore(client: { failClient })
        failStore.cacheUsageReport(stale7d, for: "7d", now: now.addingTimeInterval(-180))
        failStore.ingestDailyUsageReport(freshDay, now: now.addingTimeInterval(-30))
        XCTAssertEqual(failStore.usageStatusBar(now: now).tightest?.usedPercent, 22)

        await failStore.loadSessionUsage()
        XCTAssertEqual(failStore.usageStatusBar(now: now).tightest?.usedPercent, 22,
                       "Failed 7d refetch must not bump snapshot freshness and revive stale 95% over fresh 22%")

        // 2) Cancelled 7d refetch must not bump snapshot freshness or revive 95% over 22%.
        let cancelCfg = URLSessionConfiguration.ephemeral
        cancelCfg.protocolClasses = [Cancelled7dUsageStubProtocol.self]
        let cancelClient = APIClient(
            config: ServerConfig(baseURL: URL(string: "http://127.0.0.1:1")!, token: "t", deviceId: "d", deviceName: "dev"),
            session: URLSession(configuration: cancelCfg)
        )
        let cancelStore = DevStore(client: { cancelClient })
        cancelStore.cacheUsageReport(stale7d, for: "7d", now: now.addingTimeInterval(-180))
        cancelStore.ingestDailyUsageReport(freshDay, now: now.addingTimeInterval(-30))

        await cancelStore.loadSessionUsage()
        XCTAssertEqual(cancelStore.usageStatusBar(now: now).tightest?.usedPercent, 22,
                       "Cancelled 7d refetch must not bump snapshot freshness and revive stale 95% over fresh 22%")
    }

    func testExpired5hWindowDoesNotClearActive7dWindowThresholdBlock() throws {
        let past = ISO8601DateFormatter().string(from: now.addingTimeInterval(-300))
        let future = ISO8601DateFormatter().string(from: now.addingTimeInterval(86_400 * 3))
        let reportWithFutureReset = try decodeReport("""
        {"period":"day","byAccount":[
          {"account":"claude-main","vendor":"claude","label":"Claude","blocked":"status","status":"rejected",
           "fiveHour":{"kind":"5h","label":"5시간","usedPercent":30,"resetsAt":"\(past)","alert":"none"},
           "sevenDay":{"kind":"7d","label":"주간","usedPercent":88,"resetsAt":"\(future)","alert":"over"},
           "blockInfo":{"blocked":true,"reason":"주간 주의선 초과","resetsAt":"\(future)","kind":"window_threshold","windowKind":"7d"}}
        ]}
        """)
        let bar1 = UsageStatusBarSnapshot.build(report: reportWithFutureReset, now: now)
        let item1 = try XCTUnwrap(bar1.items.first)
        XCTAssertTrue(item1.isBlocked, "Expired 5h window must not clear active 7d window_threshold block with future blockInfo.resetsAt")
        XCTAssertEqual(item1.level, .critical)

        let reportWithTargetWindowKindOnly = try decodeReport("""
        {"period":"day","byAccount":[
          {"account":"claude-main","vendor":"claude","label":"Claude","blocked":"status","status":"rejected",
           "fiveHour":{"kind":"5h","label":"5시간","usedPercent":30,"resetsAt":"\(past)","alert":"none"},
           "sevenDay":{"kind":"7d","label":"주간","usedPercent":88,"resetsAt":"\(future)","alert":"over"},
           "blockInfo":{"blocked":true,"reason":"주간 주의선 초과","kind":"window_threshold","windowKind":"7d"}}
        ]}
        """)
        let bar2 = UsageStatusBarSnapshot.build(report: reportWithTargetWindowKindOnly, now: now)
        let item2 = try XCTUnwrap(bar2.items.first)
        XCTAssertTrue(item2.isBlocked, "Expired 5h window must not clear active 7d window_threshold block when target windowKind is still active")
        XCTAssertEqual(item2.level, .critical)
    }

    func testActiveWindowsArrayBlockedEntrySurfacesEvenWhenTopLevelIsBlockedFalse() throws {
        let future = ISO8601DateFormatter().string(from: now.addingTimeInterval(86_400))
        let report = try decodeReport("""
        {"period":"day","byAccount":[
          {"account":"codex-cli","vendor":"codex","providerId":"openai","label":"Codex",
           "windows":[{"kind":"30d","label":"30일","windowDurationMins":43200,"usedPercent":100,"resetsAt":"\(future)","alert":"blocked"}]}
        ]}
        """)
        let acct = try XCTUnwrap(report.byAccount.first)
        XCTAssertFalse(acct.isBlocked, "Precondition: top-level acct.isBlocked is false without blocked/blockInfo/mostConstrained")

        let bar = UsageStatusBarSnapshot.build(report: report, now: now)
        let item = try XCTUnwrap(bar.items.first)
        XCTAssertTrue(item.isBlocked, "Active windows[] entry with alert == blocked must surface as blocked")
        XCTAssertEqual(item.usedPercent, 100)
        XCTAssertEqual(item.level, .critical)
        XCTAssertEqual(item.windowLabel, "30일")
    }

    // MARK: - 3. OpenCode Go vs DeepSeek API classification & label parity

    func testOpenCodeHostedModelsStayUnderOpenCodeFamily() {
        XCTAssertEqual(UsageProviderFamily.of(vendor: "opencode:opencode-go/deepseek-v4-pro"), .opencode)
        XCTAssertEqual(UsageProviderFamily.of(providerId: "opencode-go/kimi-k3"), .opencode)
        XCTAssertEqual(UsageProviderFamily.of(providerId: "opencode/deepseek-chat"), .opencode)
        XCTAssertEqual(UsageProviderFamily.of(providerId: "opencode-go"), .opencode)
        XCTAssertEqual(UsageProviderFamily.of(providerId: "deepseek"), .deepseek)
        XCTAssertEqual(UsageProviderFamily.of(vendor: "deepseek-api"), .deepseek)
    }

    func testUsageProviderRowDistinguishesOpenCodeGoFromOpenCodeAndDeepSeek() {
        func row(_ id: String) -> UsageProviderRow {
            UsageProviderRow(
                providerId: id, calls: 1, failures: 0,
                inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0,
                totalTokens: 15, costKrw: 0, costUsd: 0, estKrw: 1, sources: []
            )
        }
        XCTAssertEqual(row("opencode-go").label, "OpenCode Go")
        XCTAssertEqual(row("opencode").label, "OpenCode")
        XCTAssertEqual(row("deepseek").label, "DeepSeek")
    }

    // MARK: - 4. Non-finite & far-future overflow safety

    func testResetCountdownHandlesDistantFutureWithoutTrapping() {
        let countdown = UsageChipsFormat.resetCountdown(to: .distantFuture, now: now)
        XCTAssertNotNil(countdown)
        XCTAssertTrue(countdown?.contains("일") == true)

        let sentence = UsageChipsFormat.resetSentence(to: .distantFuture, now: now)
        XCTAssertNotNil(sentence)
        XCTAssertTrue(sentence?.hasSuffix("후 리셋") == true)
    }

    func testNonFiniteBalanceAndWindowPercentFormatSafely() {
        XCTAssertEqual(UsageAccountBalance.money(.nan, "USD"), "$0.00")
        XCTAssertEqual(UsageAccountBalance.money(.infinity, "CNY"), "¥0.00")
        XCTAssertEqual(UsageAccountBalance.money(-.infinity, "KRW"), "₩0")

        let nanWindow = UsageAccountWindow(utilization: .nan, usedPercent: .nan)
        XCTAssertEqual(nanWindow.safeUsedPercent, 0)
        XCTAssertEqual(nanWindow.roundedPercent, 0)
        XCTAssertEqual(nanWindow.remaining, 100)

        let infWindow = UsageAccountWindow(utilization: .infinity, usedPercent: .infinity)
        XCTAssertEqual(infWindow.safeUsedPercent, 0)
        XCTAssertEqual(infWindow.roundedPercent, 0)
    }
}

private final class Failing7dUsageStubProtocol: URLProtocol, @unchecked Sendable {
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        let url = request.url ?? URL(string: "http://127.0.0.1:1")!
        let resp = HTTPURLResponse(url: url, statusCode: 500, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
        client?.urlProtocol(self, didReceive: resp, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(#"{"error":"boom"}"#.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }
    override func stopLoading() {}
}

private final class Cancelled7dUsageStubProtocol: URLProtocol, @unchecked Sendable {
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        client?.urlProtocol(self, didFailWithError: URLError(.cancelled))
    }
    override func stopLoading() {}
}
