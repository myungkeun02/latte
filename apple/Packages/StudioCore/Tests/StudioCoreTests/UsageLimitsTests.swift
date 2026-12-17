import XCTest
@testable import StudioCore

/// Plan labels, per-window remaining lines, specific block reasons, and live-reading account merging (usage-limits-ui).
final class UsageLimitsTests: XCTestCase {
    private let now = Date(timeIntervalSince1970: 1_796_902_000) // 2026-12-10 20:26:40 KST
    private var seoul: Calendar {
        var c = Calendar(identifier: .gregorian)
        c.timeZone = TimeZone(identifier: "Asia/Seoul")!
        return c
    }

    private func report(_ json: String) throws -> UsageReport {
        UsageReport(try AXJSON.decoder.decode(JSONValue.self, from: Data(json.utf8)))
    }

    private func reading(_ account: String?, five: Double? = nil, seven: Double? = nil, at offset: TimeInterval = -30) -> DevLiveRateLimitReading {
        DevLiveRateLimitReading(
            vendor: .claude,
            account: account,
            status: "allowed",
            fiveHour: five.map { DevRateLimitWindowReading(utilization: $0, resetsAt: now.addingTimeInterval(3600)) },
            sevenDay: seven.map { DevRateLimitWindowReading(utilization: $0, resetsAt: now.addingTimeInterval(86_400 * 3)) },
            at: now.addingTimeInterval(offset)
        )
    }

    private let singleClaude = """
    {"period":"day","byAccount":[
      {"account":"claude-secondary","vendor":"claude","providerId":"anthropic","label":"Claude Max",
       "planLabel":"Max 20x","fiveHour":{"usedPercent":28,"window":"five_hour"}}
    ]}
    """

    // MARK: - Decoding

    func testDecodesNewContractFields() throws {
        let r = try report("""
        {"period":"day","byAccount":[
          {"account":"codex-cli","vendor":"codex","providerId":"openai","label":"Codex","plan":"pro","planLabel":"Pro",
           "blocked":"status","status":"rejected",
           "sevenDay":{"kind":"30d","label":"30일","windowDurationMins":43200,"utilization":1,"usedPercent":100,"remainingPercent":0,
                       "resetsAt":"2027-01-07T08:09:51.000Z","alert":"blocked"},
           "windows":[{"kind":"30d","label":"30일","windowDurationMins":43200,"usedPercent":100,"remainingPercent":0,
                       "utilization":1,"resetsAt":"2027-01-07T08:09:51.000Z","alert":"blocked"}],
           "blockInfo":{"blocked":true,"reason":"30일 한도 100% 소진","resetsAt":"2027-01-07T08:09:51.000Z","kind":"window_exhausted","windowKind":"30d"}},
          {"account":"deepseek-api","vendor":"deepseek","providerId":"deepseek","label":"DeepSeek","plan":"api","planLabel":"API",
           "windows":[],"balance":{"amount":61.46,"currency":"USD","total":61.46,"granted":0,"toppedUp":61.46}}
        ]}
        """)
        let codex = try XCTUnwrap(r.byAccount.first { $0.account == "codex-cli" })
        XCTAssertEqual(codex.planLabel, "Pro")
        XCTAssertEqual(codex.windows.count, 1)
        XCTAssertEqual(codex.windows.first?.windowLabel, "30일")
        XCTAssertEqual(codex.windows.first?.windowDurationMins, 43200)
        XCTAssertEqual(codex.sevenDay?.windowLabel, "30일", "Server label must win over the hard-coded 7일")
        XCTAssertEqual(codex.blockInfo?.reason, "30일 한도 100% 소진")
        XCTAssertEqual(codex.blockReasonLine(now: now, calendar: seoul), "30일 한도 100% 소진 · 1/7 17:09 초기화")

        let ds = try XCTUnwrap(r.byAccount.first { $0.account == "deepseek-api" })
        XCTAssertEqual(ds.balance?.remainingLabel, "잔액 $61.46")
        XCTAssertEqual(ds.planDisplay, "API")
    }

    func testOldServerWithoutNewFieldsStillDecodes() throws {
        let r = try report("""
        {"period":"day","byAccount":[
          {"account":"claude-main","vendor":"claude","label":"Claude","blocked":"five_hour",
           "fiveHour":{"usedPercent":100,"window":"five_hour","alert":"blocked"},"balance":{"total":3.5,"currency":"USD"},
           "blockInfo":"garbage","windows":"nope"}
        ]}
        """)
        let row = try XCTUnwrap(r.byAccount.first)
        XCTAssertNil(row.planLabel)
        XCTAssertEqual(row.planDisplay, "플랜 확인 안 됨")
        XCTAssertTrue(row.windows.isEmpty)
        XCTAssertNil(row.blockInfo)
        XCTAssertEqual(row.balance?.total, 3.5)
        XCTAssertEqual(row.displayWindows.count, 1)
        XCTAssertEqual(row.blockReasonLine(now: now, calendar: seoul), "5시간 한도 100% 소진")
    }

    // MARK: - Formatting

    func testLimitLines() {
        let today = seoul.date(bySettingHour: 23, minute: 40, second: 0, of: now)!
        XCTAssertEqual(UsageChipsFormat.limitLine(label: "5시간", usedPercent: 28, resetsAt: today, now: now, calendar: seoul),
                       "5시간 창 72% 남음 · 23:40에 초기화")
        let later = seoul.date(from: DateComponents(year: 2026, month: 12, day: 20, hour: 9))!
        XCTAssertEqual(UsageChipsFormat.limitLine(label: "주간", usedPercent: 60, resetsAt: later, now: now, calendar: seoul),
                       "주간 40% 남음 · 12/20 09:00 초기화")
        let jan = seoul.date(from: DateComponents(year: 2027, month: 1, day: 7, hour: 17, minute: 9))!
        XCTAssertEqual(UsageChipsFormat.limitLine(label: "30일", usedPercent: 100, resetsAt: jan, now: now, calendar: seoul),
                       "30일 한도 100% 소진 · 1/7 17:09 초기화")
        XCTAssertEqual(UsageChipsFormat.limitLine(label: "주간", usedPercent: 10, resetsAt: nil, now: now), "주간 90% 남음")
        XCTAssertEqual(UsageChipsFormat.windowLabel(durationMins: 300), "5시간")
        XCTAssertEqual(UsageChipsFormat.windowLabel(durationMins: 10_080), "주간")
        XCTAssertEqual(UsageChipsFormat.windowLabel(durationMins: 43_200), "30일")
    }

    func testRosterCarriesPlanWindowsBlockReasonAndBalance() throws {
        let r = try report("""
        {"period":"day","byAccount":[
          {"account":"codex-cli","vendor":"codex","providerId":"openai","label":"Codex","planLabel":"Pro","blocked":"status","status":"rejected",
           "fiveHour":null,
           "sevenDay":{"kind":"30d","label":"30일","windowDurationMins":43200,"usedPercent":100,"resetsAt":"2027-01-07T08:09:51.000Z","alert":"blocked"},
           "windows":[{"kind":"30d","label":"30일","windowDurationMins":43200,"usedPercent":100,"resetsAt":"2027-01-07T08:09:51.000Z","alert":"blocked"}],
           "blockInfo":{"blocked":true,"reason":"30일 한도 100% 소진","resetsAt":"2027-01-07T08:09:51.000Z","kind":"window_exhausted"}},
          {"account":"claude-secondary","vendor":"claude","label":"Claude Max","planLabel":"Max 20x",
           "windows":[
             {"kind":"5h","label":"5시간","windowDurationMins":300,"usedPercent":28,"resetsAt":"2026-12-10T14:40:00.000Z"},
             {"kind":"7d","label":"주간","windowDurationMins":10080,"usedPercent":60,"resetsAt":"2026-12-20T00:00:00.000Z"}]},
          {"account":"kimi-api","vendor":"kimi","label":"Kimi","windows":[],"balance":{"amount":12,"currency":"USD"}}
        ]}
        """)
        let snap = UsageChipsSnapshot.build(dailyReport: r, now: now)
        let codex = try XCTUnwrap(snap.chips.first { $0.family == .codex }?.accounts.first)
        XCTAssertEqual(codex.planDisplay, "Pro")
        XCTAssertEqual(codex.allWindows.map(\.displayLabel), ["30일"])
        XCTAssertEqual(codex.blockReasonLine(now: now, calendar: seoul), "30일 한도 100% 소진 · 1/7 17:09 초기화")

        let claude = try XCTUnwrap(snap.chips.first { $0.family == .claude }?.accounts.first)
        XCTAssertEqual(claude.planDisplay, "Max 20x")
        XCTAssertEqual(claude.limitLines(now: now, calendar: seoul),
                       ["5시간 창 72% 남음 · 23:40에 초기화", "주간 40% 남음 · 12/20 09:00 초기화"])

        let kimi = try XCTUnwrap(snap.chips.first { $0.family == .kimi }?.accounts.first)
        XCTAssertEqual(kimi.balanceLabel, "잔액 $12.00")
        XCTAssertEqual(kimi.planDisplay, "플랜 확인 안 됨")
    }

    // MARK: - Duplicate Claude account

    func testLiveReadingWithNilAccountMergesIntoSoleClaude() throws {
        try assertSingleClaude(after: [reading(nil, five: 0.5)])
    }

    func testLiveReadingWithCliAccountMergesIntoSoleClaude() throws {
        try assertSingleClaude(after: [reading("claude-cli", five: 0.5)])
    }

    func testLiveReadingWithHostSpecificAccountMergesIntoSoleClaude() throws {
        try assertSingleClaude(after: [reading("mac-node/claude-default", five: 0.5)])
    }

    func testReadingsFromSeveralHostsMergeIntoOneRow() throws {
        let acct = try assertSingleClaude(after: [
            reading("mac-node/claude-default", five: 0.3, seven: 0.2, at: -60),
            reading("build-mini/claude-default", five: 0.5, at: -20),
            reading("claude-secondary", seven: 0.7, at: -10),
        ])
        XCTAssertEqual(acct.fiveHour?.roundedPercent, 50, "Newest 5h reading wins")
        XCTAssertEqual(acct.sevenDay?.roundedPercent, 70, "Newest weekly reading wins")
        XCTAssertEqual(acct.planDisplay, "Max 20x", "Server plan survives the live overlay")
        XCTAssertEqual(acct.fiveHour?.displayLabel, "5시간")
    }

    func testNoServerAccountStillYieldsOneRowForSeveralLiveReadings() {
        let readings = [reading(nil, five: 0.2, at: -40), reading("claude-cli", five: 0.4, at: -20), reading("mac-node/claude-default", five: 0.6, at: -10)]
        let snap = UsageChipsSnapshot.build(dailyReport: nil, liveReadings: Dictionary(uniqueKeysWithValues: readings.map { ($0.key, $0) }), now: now)
        let claude = snap.chips.first { $0.family == .claude }
        XCTAssertEqual(claude?.accounts.count, 1)
        XCTAssertEqual(claude?.accounts.first?.fiveHour?.roundedPercent, 60)
    }

    func testTwoRealAccountsStayTwo() throws {
        let r = try report("""
        {"period":"day","byAccount":[
          {"account":"claude-secondary","vendor":"claude","label":"Claude A","fiveHour":{"usedPercent":10,"window":"five_hour"}},
          {"account":"claude-work","vendor":"claude","label":"Claude B","fiveHour":{"usedPercent":20,"window":"five_hour"}}
        ]}
        """)
        let readings = [reading("claude-work", five: 0.8, at: -10), reading(nil, five: 0.99, at: -5), reading("claude-cli", five: 0.99, at: -4)]
        let snap = UsageChipsSnapshot.build(dailyReport: r, liveReadings: Dictionary(uniqueKeysWithValues: readings.map { ($0.key, $0) }), now: now)
        let claude = try XCTUnwrap(snap.chips.first { $0.family == .claude })
        XCTAssertEqual(claude.accounts.count, 2)
        XCTAssertEqual(Set(claude.accounts.map(\.id)), ["claude-secondary", "claude-work"])
        XCTAssertEqual(claude.accounts.first { $0.id == "claude-work" }?.fiveHour?.roundedPercent, 80)
        XCTAssertEqual(claude.accounts.first { $0.id == "claude-secondary" }?.fiveHour?.roundedPercent, 10,
                       "An unmatched reading must not overwrite an arbitrary account")
    }

    func testResolveLiveTargetRules() {
        let one = ["claude:claude-secondary"]
        XCTAssertEqual(UsageChipsSnapshot.resolveLiveTarget(family: .claude, readingAccount: "claude-secondary", familyKeys: one), .existing("claude:claude-secondary"))
        XCTAssertEqual(UsageChipsSnapshot.resolveLiveTarget(family: .claude, readingAccount: nil, familyKeys: one), .existing("claude:claude-secondary"))
        XCTAssertEqual(UsageChipsSnapshot.resolveLiveTarget(family: .claude, readingAccount: "claude-cli", familyKeys: one), .existing("claude:claude-secondary"))
        XCTAssertEqual(UsageChipsSnapshot.resolveLiveTarget(family: .claude, readingAccount: nil, familyKeys: []), .create("claude-cli"))
        let two = ["claude:a", "claude:b"]
        XCTAssertEqual(UsageChipsSnapshot.resolveLiveTarget(family: .claude, readingAccount: "mac-node/B", familyKeys: two), .existing("claude:b"))
        XCTAssertEqual(UsageChipsSnapshot.resolveLiveTarget(family: .claude, readingAccount: "claude-cli", familyKeys: two), .drop)
    }

    func testStatusBarDoesNotDuplicateSoleClaude() throws {
        let r = try report(singleClaude)
        let readings = [reading("claude-cli", five: 0.5, at: -10), reading("mac-node/claude-default", five: 0.6, at: -5)]
        let bar = UsageStatusBarSnapshot.build(report: r, liveReadings: Dictionary(uniqueKeysWithValues: readings.map { ($0.key, $0) }), now: now)
        XCTAssertEqual(bar.items.filter { $0.vendor == .claude }.count, 1)
        XCTAssertEqual(bar.items.first?.usedPercent, 60)
    }

    // MARK: - Review fixes (Neon BLOCK on #49)

    func testBurnRateAccountsUseServerLabels() throws {
        let r = try report("""
        {"period":"day","burnRate":{"accounts":[
          {"account":"codex-cli","vendor":"codex","window":"seven_day","kind":"30d","label":"30일","windowDurationMins":43200,"usedPercent":100,"remainingPercent":0},
          {"account":"claude-secondary","vendor":"claude","window":"seven_day","windowDurationMins":10080,"usedPercent":60},
          {"account":"claude-old","vendor":"claude","window":"seven_day","usedPercent":10},
          {"account":"claude-5h","vendor":"claude","window":"five_hour","usedPercent":10}
        ]}}
        """)
        let labels = r.burnRate?.accounts.map(\.windowLabel)
        XCTAssertEqual(labels, ["30일", "주간", "주간", "5시간"])
        XCTAssertFalse(labels?.contains("7일") ?? true)
    }

    func testStatusBarLiveReadingKeepsServerLongWindowLabel() throws {
        let r = try report("""
        {"period":"day","byAccount":[
          {"account":"codex-cli","vendor":"codex","label":"Codex",
           "sevenDay":{"kind":"30d","label":"30일","windowDurationMins":43200,"usedPercent":40}}
        ]}
        """)
        let live = DevLiveRateLimitReading(vendor: .codex, account: "codex-cli", status: "allowed",
                                           sevenDay: DevRateLimitWindowReading(utilization: 0.5, resetsAt: now.addingTimeInterval(86_400)),
                                           at: now.addingTimeInterval(-5))
        let bar = UsageStatusBarSnapshot.build(report: r, liveReadings: [live.key: live], now: now)
        XCTAssertEqual(bar.items.first?.windowLabel, "30일")
        XCTAssertEqual(bar.items.first?.usedPercent, 50)
    }

    func testUnknownPlanStringIsMuted() throws {
        let r = try report("""
        {"period":"day","byAccount":[
          {"account":"agy-cli","vendor":"agy","label":"Antigravity","plan":null,"planLabel":"플랜 확인 안 됨"},
          {"account":"claude-secondary","vendor":"claude","label":"Claude","planLabel":"Max 20x"}
        ]}
        """)
        XCTAssertTrue(r.byAccount[0].isPlanUnknown)
        XCTAssertFalse(r.byAccount[1].isPlanUnknown)
        let snap = UsageChipsSnapshot.build(dailyReport: r, now: now)
        XCTAssertEqual(snap.chips.first { $0.family == .agy }?.accounts.first?.isPlanUnknown, true)
        XCTAssertEqual(snap.chips.first { $0.family == .claude }?.accounts.first?.isPlanUnknown, false)
    }

    func testStatusBlockWithExpiredBlockInfoIsReleased() throws {
        let past = ISO8601DateFormatter().string(from: now.addingTimeInterval(-600))
        let r = try report("""
        {"period":"day","byAccount":[
          {"account":"codex-cli","vendor":"codex","label":"Codex","blocked":"status","status":"rejected",
           "sevenDay":{"kind":"30d","label":"30일","windowDurationMins":43200,"usedPercent":100,"resetsAt":"\(past)","alert":"blocked"},
           "windows":[{"kind":"30d","label":"30일","windowDurationMins":43200,"usedPercent":100,"resetsAt":"\(past)","alert":"blocked"}],
           "blockInfo":{"blocked":true,"reason":"30일 한도 100% 소진","resetsAt":"\(past)","kind":"window_exhausted","windowKind":"30d"}}
        ]}
        """)
        let chip = try XCTUnwrap(UsageChipsSnapshot.build(dailyReport: r, now: now).chips.first { $0.family == .codex })
        let acct = try XCTUnwrap(chip.accounts.first)
        XCTAssertFalse(acct.isBlocked, "Stale status block must clear once its window/blockInfo reset passed")
        XCTAssertNil(acct.blockReasonLine(now: now))
        XCTAssertFalse(chip.isBlocked)
    }

    func testStatusBlockStillActiveStaysBlocked() throws {
        let r = try report("""
        {"period":"day","byAccount":[
          {"account":"codex-cli","vendor":"codex","label":"Codex","blocked":"status","status":"rejected",
           "sevenDay":{"kind":"30d","label":"30일","windowDurationMins":43200,"usedPercent":100,"resetsAt":"2027-01-07T08:09:51.000Z","alert":"blocked"},
           "blockInfo":{"blocked":true,"reason":"30일 한도 100% 소진","resetsAt":"2027-01-07T08:09:51.000Z","kind":"window_exhausted"}}
        ]}
        """)
        let acct = try XCTUnwrap(UsageChipsSnapshot.build(dailyReport: r, now: now).chips.first { $0.family == .codex }?.accounts.first)
        XCTAssertTrue(acct.isBlocked)
        XCTAssertEqual(acct.blockReasonShort, "30일 한도 100% 소진")
    }

    func testLongWindowFillsEmptyLongSlot() throws {
        let r = try report("""
        {"period":"day","byAccount":[
          {"account":"codex-cli","vendor":"codex","label":"Codex",
           "fiveHour":{"kind":"5h","label":"5시간","windowDurationMins":300,"usedPercent":10},
           "windows":[{"kind":"5h","label":"5시간","windowDurationMins":300,"usedPercent":10},
                      {"kind":"30d","label":"30일","windowDurationMins":43200,"usedPercent":95,"alert":"over"}]}
        ]}
        """)
        let acct = try XCTUnwrap(UsageChipsSnapshot.build(dailyReport: r, now: now).chips.first { $0.family == .codex }?.accounts.first)
        XCTAssertEqual(acct.sevenDay?.displayLabel, "30일")
        XCTAssertTrue(acct.extraWindows.isEmpty)
        XCTAssertEqual(acct.tightestWindow?.displayLabel, "30일", "The 30d window must count toward the tightest window")
    }

    @discardableResult
    private func assertSingleClaude(after readings: [DevLiveRateLimitReading], file: StaticString = #filePath, line: UInt = #line) throws -> UsageRosterAccount {
        let r = try report(singleClaude)
        let live = Dictionary(uniqueKeysWithValues: readings.map { ($0.key, $0) })
        let snap = UsageChipsSnapshot.build(dailyReport: r, liveReadings: live, now: now)
        let claude = try XCTUnwrap(snap.chips.first { $0.family == .claude }, file: file, line: line)
        XCTAssertEqual(claude.accounts.count, 1, "Live reading must merge into claude-secondary, not add a row", file: file, line: line)
        XCTAssertEqual(claude.accounts.first?.id, "claude-secondary", file: file, line: line)
        return try XCTUnwrap(claude.accounts.first, file: file, line: line)
    }
}
