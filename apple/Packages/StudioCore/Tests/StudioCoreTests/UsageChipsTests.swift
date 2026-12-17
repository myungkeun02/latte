import XCTest
@testable import StudioCore

final class UsageChipsTests: XCTestCase {
    private let baseNow = Date(timeIntervalSince1970: 1_796_902_000) // 2026-12-10 ~11:26 UTC
    private func iso(_ d: Date) -> String { ISO8601DateFormatter().string(from: d) }

    func testThresholdBoundaries() {
        XCTAssertEqual(UsageChipLevel.from(usedPercent: nil, isBlocked: false), .normal)
        XCTAssertEqual(UsageChipLevel.from(usedPercent: 0, isBlocked: false), .normal)
        XCTAssertEqual(UsageChipLevel.from(usedPercent: 69.9, isBlocked: false), .normal)
        XCTAssertEqual(UsageChipLevel.from(usedPercent: 70.0, isBlocked: false), .warn)
        XCTAssertEqual(UsageChipLevel.from(usedPercent: 85.0, isBlocked: false), .warn)
        XCTAssertEqual(UsageChipLevel.from(usedPercent: 90.0, isBlocked: false), .warn)
        XCTAssertEqual(UsageChipLevel.from(usedPercent: 90.1, isBlocked: false), .danger)
        XCTAssertEqual(UsageChipLevel.from(usedPercent: 100.0, isBlocked: false), .danger)
        // Blocked always escalates to danger even at 0%
        XCTAssertEqual(UsageChipLevel.from(usedPercent: 0, isBlocked: true), .danger)
        // Non-finite or out-of-range values clamp safely
        XCTAssertEqual(UsageChipLevel.from(usedPercent: .nan, isBlocked: false), .normal)
        XCTAssertEqual(UsageChipLevel.from(usedPercent: -10, isBlocked: false), .normal)
        XCTAssertEqual(UsageChipLevel.from(usedPercent: 150, isBlocked: false), .danger)

        XCTAssertFalse(UsageChipLevel.normal.isUrgent)
        XCTAssertTrue(UsageChipLevel.warn.isUrgent)
        XCTAssertTrue(UsageChipLevel.danger.isUrgent)
    }

    func testTightestWindowSelection() {
        let soon = baseNow.addingTimeInterval(3600)
        let later = baseNow.addingTimeInterval(86400)

        // Higher usedPercent wins (7d > 5h)
        let fLow = UsageChipWindow(kind: .fiveHour, usedPercent: 12, resetsAt: soon)
        let sHigh = UsageChipWindow(kind: .sevenDay, usedPercent: 78, resetsAt: later)
        XCTAssertEqual(UsageChipWindow.tightest(fiveHour: fLow, sevenDay: sHigh, now: baseNow)?.kind, .sevenDay)

        // Higher usedPercent wins (5h > 7d)
        let fHigh = UsageChipWindow(kind: .fiveHour, usedPercent: 92, resetsAt: soon)
        XCTAssertEqual(UsageChipWindow.tightest(fiveHour: fHigh, sevenDay: sHigh, now: baseNow)?.kind, .fiveHour)

        // Blocked beats non-blocked regardless of numeric percentage
        let fBlocked = UsageChipWindow(kind: .fiveHour, usedPercent: 50, resetsAt: soon, alert: "blocked")
        let s95 = UsageChipWindow(kind: .sevenDay, usedPercent: 95, resetsAt: later, alert: "over")
        XCTAssertEqual(UsageChipWindow.tightest(fiveHour: fBlocked, sevenDay: s95, now: baseNow)?.kind, .fiveHour)

        // Tie on usedPercent: sooner pending reset wins
        let fTieLater = UsageChipWindow(kind: .fiveHour, usedPercent: 40, resetsAt: later)
        let sTieSooner = UsageChipWindow(kind: .sevenDay, usedPercent: 40, resetsAt: soon)
        XCTAssertEqual(UsageChipWindow.tightest(fiveHour: fTieLater, sevenDay: sTieSooner, now: baseNow)?.kind, .sevenDay)

        // Tie with no reset dates: 5h wins
        let fNoReset = UsageChipWindow(kind: .fiveHour, usedPercent: 40)
        let sNoReset = UsageChipWindow(kind: .sevenDay, usedPercent: 40)
        XCTAssertEqual(UsageChipWindow.tightest(fiveHour: fNoReset, sevenDay: sNoReset, now: baseNow)?.kind, .fiveHour)

        // Nil cases
        XCTAssertNil(UsageChipWindow.tightest(fiveHour: nil, sevenDay: nil, now: baseNow))
        XCTAssertEqual(UsageChipWindow.tightest(fiveHour: fLow, sevenDay: nil, now: baseNow)?.kind, .fiveHour)
        XCTAssertEqual(UsageChipWindow.tightest(fiveHour: nil, sevenDay: sHigh, now: baseNow)?.kind, .sevenDay)
    }

    func testProviderFamilyResolution() {
        XCTAssertEqual(UsageProviderFamily.of(vendor: "claude", providerId: "anthropic"), .claude)
        XCTAssertEqual(UsageProviderFamily.of(vendor: "codex", providerId: "openai"), .codex)
        XCTAssertEqual(UsageProviderFamily.of(vendor: "agy", providerId: "antigravity"), .agy)
        XCTAssertEqual(UsageProviderFamily.of(vendor: "gemini", providerId: "google"), .agy)
        XCTAssertEqual(UsageProviderFamily.of(providerId: "deepseek"), .deepseek)
        XCTAssertEqual(UsageProviderFamily.of(vendor: "kimi", providerId: "moonshot"), .kimi)
        XCTAssertEqual(UsageProviderFamily.of(providerId: "opencode-go"), .opencode)
        XCTAssertNil(UsageProviderFamily.of(vendor: "unknown-vendor", providerId: "other"))
    }

    func testSnapshotGroupingRouterPreferenceAndOptionalProviders() throws {
        let json = """
        {
          "period":"day",
          "until":"2026-12-10T11:26:00.000Z",
          "totals":{"calls":130,"failures":2,"estKrw":22000,"totalTokens":4200000},
          "byProvider":[
            {"providerId":"anthropic","calls":43,"failures":2,"totalTokens":1500000,"costKrw":0,"estKrw":8900,"sources":["llm"]},
            {"providerId":"deepseek","calls":9,"failures":0,"totalTokens":180000,"costKrw":420,"estKrw":420,"sources":["llm"]}
          ],
          "byAccount":[
            {
              "account":"claude-secondary","vendor":"claude","providerId":"anthropic","label":"Claude Pro/Max (2)",
              "status":"allowed","blocked":null,"headroom":0.6,"calls":41,"failures":2,"totalTokens":1430404,"costKrw":0,"estKrw":8648,
              "fiveHour":{"utilization":0.74,"usedPercent":74,"resetsAt":"2026-12-10T13:26:00.000Z","alert":"none"},
              "sevenDay":{"utilization":0.40,"usedPercent":40,"resetsAt":"2026-12-16T18:00:00.000Z","alert":"none"},
              "mostConstrained":{"window":"five_hour","utilization":0.74,"usedPercent":74,"resetsAt":"2026-12-10T13:26:00.000Z","alert":"none"},
              "lastReadingAt":"2026-12-10T11:20:00.000Z"
            },
            {
              "account":"claude-primary","vendor":"claude","providerId":"anthropic","label":"Claude Pro/Max (1)",
              "status":"allowed","blocked":null,"headroom":1.4,"calls":2,"failures":0,"totalTokens":69596,"costKrw":0,"estKrw":252,
              "fiveHour":{"utilization":0.10,"usedPercent":10,"resetsAt":"2026-12-10T14:00:00.000Z","alert":"none"},
              "sevenDay":{"utilization":0.12,"usedPercent":12,"resetsAt":"2026-12-16T18:00:00.000Z","alert":"none"},
              "mostConstrained":{"window":"seven_day","utilization":0.12,"usedPercent":12,"resetsAt":"2026-12-16T18:00:00.000Z","alert":"none"},
              "lastReadingAt":"2026-12-10T11:22:00.000Z"
            },
            {
              "account":"gemini-pro","vendor":"gemini","providerId":"google","label":"Antigravity(agy) · Google AI Pro",
              "status":null,"blocked":null,"headroom":1.0,"calls":82,"failures":1,"totalTokens":2428941,"costKrw":0,"estKrw":12673,
              "fiveHour":null,"sevenDay":null,"mostConstrained":null,"lastReadingAt":null
            },
            {
              "account":"agy-cli","vendor":"agy","providerId":"antigravity","label":"Antigravity CLI",
              "status":null,"blocked":null,"headroom":1.0,"calls":7,"failures":1,"totalTokens":456397,"costKrw":0,"estKrw":2531,
              "fiveHour":null,"sevenDay":null,"mostConstrained":null,"lastReadingAt":null
            }
          ]
        }
        """
        let raw = try JSONDecoder().decode(JSONValue.self, from: Data(json.utf8))
        let report = UsageReport(raw)
        let snap = UsageChipsSnapshot.build(
            dailyReport: report,
            updatedAt: baseNow.addingTimeInterval(-30),
            isOnline: true,
            now: baseNow
        )

        XCTAssertEqual(snap.chips.map(\.family), [.claude, .agy, .deepseek])
        XCTAssertEqual(snap.freshness, .live)
        XCTAssertTrue(snap.periodIsDaily)

        let claude = try XCTUnwrap(snap.chips.first { $0.family == .claude })
        // Router prefers claude-primary (headroom 1.4 > 0.6), so the family chip truthfully reflects claude-primary's
        // tightest window (12% 7d, normal) while surfacing the hot non-preferred seat (claude-secondary 74% warn) via `hasHotSeat`.
        XCTAssertEqual(claude.tightestWindow?.kind, .sevenDay)
        XCTAssertEqual(claude.tightestWindow?.roundedPercent, 12)
        XCTAssertEqual(claude.level, .normal)
        XCTAssertEqual(claude.percentText, "12%")
        XCTAssertTrue(claude.hasHotSeat)
        XCTAssertEqual(claude.hotSeatLevel, .warn)
        XCTAssertTrue(claude.tooltipText(now: baseNow, freshness: .live).contains("74%"))
        XCTAssertEqual(claude.preferredAccountId, "claude-primary")
        XCTAssertEqual(claude.accounts.first?.id, "claude-primary")
        XCTAssertTrue(claude.accounts.first?.isPreferredByRouter == true)

        let agy = try XCTUnwrap(snap.chips.first { $0.family == .agy })
        XCTAssertEqual(agy.accounts.count, 2)
        XCTAssertEqual(agy.percentText, "2.9M")
        XCTAssertEqual(agy.preferredAccountId, "gemini-pro")
        XCTAssertEqual(agy.todayTokens, 2_428_941 + 456_397, accuracy: 1)

        let deepseek = try XCTUnwrap(snap.chips.first { $0.family == .deepseek })
        XCTAssertEqual(deepseek.todayCostKrw, 420)
        XCTAssertEqual(deepseek.accounts.first?.todaySpendLabel, "₩420")
    }

    func testLiveRateLimitStreamParsingAndOverlay() throws {
        // 1) Parse SSE event (wrapped format)
        let sse = SSEMessage(
            event: "rate_limit",
            data: #"{"reading":{"vendor":"codex","account":"codex-cli","status":"allowed","fiveHour":{"utilization":0.93,"resetsAt":1796909200},"sevenDay":{"utilization":0.42,"resetsAt":1797400000},"at":"2026-12-10T11:26:30.000Z"}}"#
        )
        let parsed = DevStreamEvent.parse(sse)
        guard case .rateLimit(let reading)? = parsed else {
            return XCTFail("Expected .rateLimit event")
        }
        XCTAssertEqual(reading.vendor, .codex)
        XCTAssertEqual(reading.account, "codex-cli")
        XCTAssertEqual(reading.fiveHour?.usedPercent, 93)

        // 2) Parse non-core vendor (deepseek) with ISO resetsAt
        let deepseekSSE = SSEMessage(
            event: "rate_limit",
            data: #"{"vendor":"deepseek","account":"deepseek-main","fiveHour":{"utilization":0.55,"resetsAt":"2026-12-10T14:00:00.000Z"}}"#
        )
        guard case .rateLimit(let dsReading)? = DevStreamEvent.parse(deepseekSSE) else {
            return XCTFail("Expected bare .rateLimit event")
        }
        XCTAssertEqual(dsReading.rawVendor, "deepseek")
        XCTAssertEqual(UsageProviderFamily.of(vendor: dsReading.rawVendor, account: dsReading.account), .deepseek)

        // 3) Overlay newer live reading onto snapshot
        let baseJSON = """
        {
          "period":"day",
          "byAccount":[
            {
              "account":"codex-cli","vendor":"codex","providerId":"openai","label":"Codex CLI",
              "status":"allowed","headroom":1.0,"calls":5,"totalTokens":120000,"estKrw":900,
              "fiveHour":{"utilization":0.30,"usedPercent":30,"alert":"none"},
              "lastReadingAt":"2026-12-10T11:00:00.000Z"
            }
          ]
        }
        """
        let report = UsageReport(try JSONDecoder().decode(JSONValue.self, from: Data(baseJSON.utf8)))
        let snap = UsageChipsSnapshot.build(
            dailyReport: report,
            liveReadings: [reading.key: reading, dsReading.key: dsReading],
            updatedAt: baseNow,
            isOnline: true,
            now: baseNow
        )

        let codex = try XCTUnwrap(snap.chips.first { $0.family == .codex })
        XCTAssertEqual(codex.tightestWindow?.roundedPercent, 93)
        XCTAssertEqual(codex.level, .danger)
        XCTAssertTrue(codex.isLiveReading)
        // Today's tokens from report are preserved alongside overlaid live window!
        XCTAssertEqual(codex.todayTokens, 120_000)

        let ds = try XCTUnwrap(snap.chips.first { $0.family == .deepseek })
        XCTAssertEqual(ds.tightestWindow?.roundedPercent, 55)
        XCTAssertEqual(ds.level, .normal)
    }

    func testCollapseRulesPreferUrgentChipsOverCalmChips() {
        let specs = [
            UsageChipWidthSpec(id: "claude", urgent: false, detailedWidth: 92, compactWidth: 52),
            UsageChipWidthSpec(id: "codex", urgent: true, detailedWidth: 88, compactWidth: 52),
            UsageChipWidthSpec(id: "agy", urgent: false, detailedWidth: 76, compactWidth: 48),
            UsageChipWidthSpec(id: "deepseek", urgent: false, detailedWidth: 104, compactWidth: 52)
        ]

        // Wide enough for all detailed chips: 92+88+76+104 + 3*6 = 378 (+4 slack = 382)
        let wide = UsageChipsLayout.choose(availableWidth: 400, chips: specs)
        XCTAssertEqual(wide.mode, .detailed)
        XCTAssertEqual(wide.visibleIds, ["claude", "codex", "agy", "deepseek"])
        XCTAssertTrue(wide.collapsedIds.isEmpty)

        // Narrower: detailed doesn't fit, compact fits (52+52+48+52 + 18 = 222, +4 slack = 226)
        let narrow = UsageChipsLayout.choose(availableWidth: 260, chips: specs)
        XCTAssertEqual(narrow.mode, .compact)
        XCTAssertEqual(narrow.visibleIds, ["claude", "codex", "agy", "deepseek"])
        XCTAssertTrue(narrow.collapsedIds.isEmpty)

        // Very narrow: overflows into "+N", dropping calm chips from the end (deepseek, agy) while preserving urgent codex!
        let tiny = UsageChipsLayout.choose(availableWidth: 165, chips: specs, chipGap: 6, overflowChipWidth: 32)
        XCTAssertEqual(tiny.mode, .overflow)
        XCTAssertTrue(tiny.visibleIds.contains("codex"), "Urgent chip must survive before calm chips")
        XCTAssertTrue(tiny.collapsedIds.contains("deepseek"))
        XCTAssertTrue(tiny.collapsedIds.contains("agy"))
    }

    func testFreshnessOfflineStaleAndFormatting() {
        // Live (< 2 min)
        XCTAssertEqual(
            UsageFreshness.compute(updatedAt: baseNow.addingTimeInterval(-60), isOnline: true, hasRefreshError: false, now: baseNow),
            .live
        )
        // Stale (>= 2 min)
        let stale = UsageFreshness.compute(updatedAt: baseNow.addingTimeInterval(-310), isOnline: true, hasRefreshError: false, now: baseNow)
        XCTAssertEqual(stale, .stale(minutes: 5))
        XCTAssertEqual(stale.shortLabel, "5분 전")
        XCTAssertTrue(stale.isStaleOrOffline)

        // Refresh error forces stale even if < 2 min
        let errStale = UsageFreshness.compute(updatedAt: baseNow.addingTimeInterval(-30), isOnline: true, hasRefreshError: true, now: baseNow)
        XCTAssertEqual(errStale, .stale(minutes: 1))
        XCTAssertEqual(errStale.shortLabel, "1분 전")

        // Offline with cached snapshot
        let offlineCached = UsageFreshness.compute(updatedAt: baseNow.addingTimeInterval(-720), isOnline: false, hasRefreshError: false, now: baseNow)
        XCTAssertEqual(offlineCached, .offline(minutes: 12))
        XCTAssertEqual(offlineCached.shortLabel, "오프라인 · 12분 전")
        XCTAssertTrue(offlineCached.isOffline)

        // Offline with no cache
        let offlineEmpty = UsageFreshness.compute(updatedAt: nil, isOnline: false, hasRefreshError: false, now: baseNow)
        XCTAssertEqual(offlineEmpty, .offline(minutes: nil))
        XCTAssertEqual(offlineEmpty.shortLabel, "오프라인")

        // Reset countdowns
        XCTAssertNil(UsageChipsFormat.resetCountdown(to: nil, now: baseNow))
        XCTAssertEqual(UsageChipsFormat.resetCountdown(to: baseNow.addingTimeInterval(30), now: baseNow), "곧")
        XCTAssertEqual(UsageChipsFormat.resetSentence(to: baseNow.addingTimeInterval(30), now: baseNow), "곧 리셋")
        XCTAssertEqual(UsageChipsFormat.resetCountdown(to: baseNow.addingTimeInterval(42 * 60), now: baseNow), "42분")
        XCTAssertEqual(UsageChipsFormat.resetCountdown(to: baseNow.addingTimeInterval(195 * 60), now: baseNow), "3시간 15분")
        XCTAssertEqual(UsageChipsFormat.resetSentence(to: baseNow.addingTimeInterval(195 * 60), now: baseNow), "3시간 15분 후 리셋")
        XCTAssertEqual(UsageChipsFormat.resetCountdown(to: baseNow.addingTimeInterval((6 * 24 + 6) * 3600), now: baseNow), "6일 6시간")
        XCTAssertEqual(UsageChipsFormat.ageMinutesLabel(0), "방금")
        XCTAssertEqual(UsageChipsFormat.ageMinutesLabel(7), "7분 전")
        XCTAssertEqual(UsageChipsFormat.ageMinutesLabel(125), "2시간 전")
    }

    func testTooltipIncludesResetAndStaleness() {
        let win = UsageChipWindow(kind: .fiveHour, usedPercent: 84, resetsAt: baseNow.addingTimeInterval(90 * 60))
        let acct = UsageRosterAccount(
            id: "claude-primary", family: .claude, vendor: .claude, label: "Claude Pro/Max (1)",
            headroom: 1.0, fiveHour: win, tightestWindow: win, isPreferredByRouter: true
        )
        let chip = ProviderUsageChip(
            family: .claude, accounts: [acct], tightestWindow: win,
            isBlocked: false, hasAnyBlockedAccount: false, preferredAccountId: "claude-primary",
            todayTokens: 500_000, todayCostKrw: 0, todayEstKrw: 4200, isLiveReading: true, lastReadingAt: baseNow
        )

        let liveTip = chip.tooltipText(now: baseNow, freshness: .live)
        XCTAssertTrue(liveTip.contains("Claude"))
        XCTAssertTrue(liveTip.contains("5시간 창 16% 남음"), liveTip)
        XCTAssertTrue(liveTip.contains("초기화"), liveTip)
        XCTAssertFalse(liveTip.contains("분 전"))

        let staleTip = chip.tooltipText(now: baseNow, freshness: .stale(minutes: 4))
        XCTAssertTrue(staleTip.contains("4분 전"))
    }

    @MainActor
    func testDevStoreAppliesLiveRateLimitAndOfflineState() {
        let store = DevStore(client: { nil })
        let reading = DevLiveRateLimitReading(
            vendor: .claude,
            account: "claude-primary",
            status: "allowed",
            fiveHour: DevRateLimitWindowReading(utilization: 0.88, resetsAt: baseNow.addingTimeInterval(3600).timeIntervalSince1970),
            sevenDay: DevRateLimitWindowReading(utilization: 0.42),
            at: baseNow.addingTimeInterval(-20)
        )
        store.applyLiveRateLimit(reading, now: baseNow)

        let onlineSnap = store.usageChipsSnapshot(isOnline: true, now: baseNow)
        XCTAssertEqual(onlineSnap.freshness, .live)
        XCTAssertEqual(onlineSnap.chips.first?.family, .claude)
        XCTAssertEqual(onlineSnap.chips.first?.tightestWindow?.roundedPercent, 88)
        XCTAssertEqual(onlineSnap.chips.first?.level, .warn)

        let offlineLater = store.usageChipsSnapshot(isOnline: false, now: baseNow.addingTimeInterval(320))
        XCTAssertEqual(offlineLater.freshness, .offline(minutes: 5))
        XCTAssertEqual(offlineLater.freshness.shortLabel, "오프라인 · 5분 전")
    }

    func testStaleOrResetPassedLiveReadingDoesNotOverrideFreshServerData() throws {
        let serverJSON = """
        {
          "period":"day",
          "byAccount":[
            {
              "account":"claude-primary","vendor":"claude","providerId":"anthropic","label":"Claude Pro/Max (1)",
              "status":"allowed","blocked":null,"headroom":1.2,"calls":10,"totalTokens":100000,"estKrw":1000,
              "fiveHour":{"utilization":0.10,"usedPercent":10,"resetsAt":"2026-12-10T16:00:00.000Z","alert":"none"},
              "lastReadingAt":"2026-12-10T11:25:00.000Z"
            }
          ]
        }
        """
        let report = UsageReport(try JSONDecoder().decode(JSONValue.self, from: Data(serverJSON.utf8)))

        // 1) Reading with missing `at` never overrides server reading that has `lastReadingAt`
        let undated = DevLiveRateLimitReading(
            vendor: .claude,
            account: "claude-primary",
            status: "rejected",
            fiveHour: DevRateLimitWindowReading(utilization: 0.99),
            at: nil
        )
        let snap1 = UsageChipsSnapshot.build(dailyReport: report, liveReadings: [undated.key: undated], updatedAt: baseNow, now: baseNow)
        XCTAssertEqual(snap1.chips.first?.tightestWindow?.roundedPercent, 10)
        XCTAssertEqual(snap1.chips.first?.isBlocked, false)

        // 2) Live reading older than max age (10 min) is dropped even if `lastReadingAt` were missing
        let expired = DevLiveRateLimitReading(
            vendor: .claude,
            account: "claude-primary",
            status: "allowed",
            fiveHour: DevRateLimitWindowReading(utilization: 0.95),
            at: baseNow.addingTimeInterval(-700)
        )
        let snap2 = UsageChipsSnapshot.build(dailyReport: report, liveReadings: [expired.key: expired], updatedAt: baseNow, now: baseNow)
        XCTAssertEqual(snap2.chips.first?.tightestWindow?.roundedPercent, 10)

        // 3) Live reading whose window reset time already passed is ignored
        let resetPassed = DevLiveRateLimitReading(
            vendor: .claude,
            account: "claude-primary",
            status: "allowed",
            fiveHour: DevRateLimitWindowReading(utilization: 0.95, resetsAt: baseNow.addingTimeInterval(-60).timeIntervalSince1970),
            at: baseNow.addingTimeInterval(-10)
        )
        let snap3 = UsageChipsSnapshot.build(dailyReport: report, liveReadings: [resetPassed.key: resetPassed], updatedAt: baseNow, now: baseNow)
        XCTAssertEqual(snap3.chips.first?.tightestWindow?.roundedPercent, 10)
    }

    func testNewerAllowedLiveReadingClearsBlockedStateAndAvoidsPhantomAccount() throws {
        let serverJSON = """
        {
          "period":"day",
          "byAccount":[
            {
              "account":"claude-main","vendor":"claude","providerId":"anthropic","label":"Claude Main",
              "status":"rejected","blocked":"five_hour","headroom":0.0,"calls":20,"totalTokens":200000,"estKrw":2000,
              "fiveHour":{"utilization":1.0,"usedPercent":100,"alert":"blocked"},
              "lastReadingAt":"2026-12-10T11:20:00.000Z"
            }
          ]
        }
        """
        let report = UsageReport(try JSONDecoder().decode(JSONValue.self, from: Data(serverJSON.utf8)))
        // Live reading with empty account merges into sole Claude account and clears blocked state!
        let recovered = DevLiveRateLimitReading(
            vendor: .claude,
            account: nil,
            status: "allowed",
            fiveHour: DevRateLimitWindowReading(utilization: 0.15, resetsAt: baseNow.addingTimeInterval(14400).timeIntervalSince1970),
            at: baseNow.addingTimeInterval(-5)
        )
        let snap = UsageChipsSnapshot.build(dailyReport: report, liveReadings: [recovered.key: recovered], updatedAt: baseNow, now: baseNow)
        let claude = try XCTUnwrap(snap.chips.first { $0.family == .claude })
        XCTAssertEqual(claude.accounts.count, 1, "Must merge into sole account instead of creating phantom claude-cli")
        XCTAssertEqual(claude.accounts.first?.id, "claude-main")
        XCTAssertFalse(claude.isBlocked)
        XCTAssertEqual(claude.tightestWindow?.roundedPercent, 15)
        XCTAssertEqual(claude.level, .normal)
    }

    func testMalformedRateLimitEventsRejectedAndMsEpochNormalized() {
        XCTAssertNil(DevStreamEvent.parse(SSEMessage(event: "rate_limit", data: "{}")))
        XCTAssertNil(DevStreamEvent.parse(SSEMessage(event: "rate_limit", data: #"{"vendor":""}"#)))
        XCTAssertNil(DevStreamEvent.parse(SSEMessage(event: "rate_limit", data: #"{"vendor":"claude"}"#)))
        // Missing utilization/usedPercent inside window must fail decoding so it cannot overwrite 93%/blocked with 0%
        XCTAssertNil(DevStreamEvent.parse(SSEMessage(event: "rate_limit", data: #"{"vendor":"claude","fiveHour":{}}"#)))
        XCTAssertNil(DevStreamEvent.parse(SSEMessage(event: "rate_limit", data: #"{"vendor":"claude","account":"claude-primary","fiveHour":{"resetsAt":1796909200}}"#)))

        // Millisecond epoch resetsAt (> 1e12) normalizes to Unix seconds
        let msEpoch = Int64(baseNow.addingTimeInterval(3600).timeIntervalSince1970 * 1000)
        let msSSE = SSEMessage(
            event: "rate_limit",
            data: #"{"vendor":"anthropic","account":"claude-primary","fiveHour":{"utilization":0.5,"resetsAt":\#(msEpoch)}}"#
        )
        guard case .rateLimit(let reading)? = DevStreamEvent.parse(msSSE) else {
            return XCTFail("Expected parsed reading")
        }
        XCTAssertEqual(reading.key, "claude:claude-primary")
        XCTAssertEqual(reading.fiveHour?.resetsAt?.timeIntervalSince1970 ?? 0, baseNow.addingTimeInterval(3600).timeIntervalSince1970, accuracy: 1.0)
    }

    func testSingleChipNeverCollapsesIntoPlusOne() {
        let one = [UsageChipWidthSpec(id: "claude", urgent: false, detailedWidth: 92, compactWidth: 52)]
        let narrow = UsageChipsLayout.choose(availableWidth: 40, chips: one)
        XCTAssertEqual(narrow.mode, .compact)
        XCTAssertEqual(narrow.visibleIds, ["claude"])
        XCTAssertTrue(narrow.collapsedIds.isEmpty)
    }

    @MainActor
    func testCancelledUsageFetchDoesNotRecordRefreshErrorAndStampsAndPrunesLiveReadings() async throws {
        let cfg = URLSessionConfiguration.ephemeral
        cfg.protocolClasses = [CancelledStubProtocol.self]
        let session = URLSession(configuration: cfg)
        let client = APIClient(
            config: ServerConfig(baseURL: URL(string: "http://127.0.0.1:1")!, token: "tok", deviceId: "d", deviceName: "dev"),
            session: session
        )
        let store = DevStore(client: { client })
        // Undated SSE reading (`at == nil`): stamps `receivedAt` for age pruning, leaves `at == nil`,
        // and does NOT advance `usageUpdatedAt`.
        store.applyLiveRateLimit(
            DevLiveRateLimitReading(vendor: .claude, account: "claude-primary", status: "allowed", fiveHour: DevRateLimitWindowReading(utilization: 0.4), at: nil),
            now: baseNow.addingTimeInterval(-120)
        )
        XCTAssertNil(store.liveRateLimits["claude:claude-primary"]?.at)
        XCTAssertNotNil(store.liveRateLimits["claude:claude-primary"]?.receivedAt)
        XCTAssertNil(store.usageUpdatedAt)

        // Cancelled URLError must NOT set usageRefreshError
        await store.loadUsageChips(force: true)
        XCTAssertNil(store.usageRefreshError)

        // Prune removes superseded live reading when server report has newer lastReadingAt
        let newerServer = UsageReport(try JSONDecoder().decode(JSONValue.self, from: Data(#"{"period":"day","byAccount":[{"account":"claude-primary","vendor":"claude","providerId":"anthropic","label":"Claude","lastReadingAt":"2026-12-10T11:26:30.000Z"}]}"#.utf8)))
        store.pruneLiveRateLimits(against: newerServer, now: baseNow)
        XCTAssertTrue(store.liveRateLimits.isEmpty)

        // Prune also removes nil-account live reading when sole family server account is newer
        store.applyLiveRateLimit(
            DevLiveRateLimitReading(vendor: .claude, account: nil, status: "allowed", fiveHour: DevRateLimitWindowReading(utilization: 0.5), at: baseNow.addingTimeInterval(-60)),
            now: baseNow
        )
        XCTAssertEqual(store.liveRateLimits.count, 1)
        store.pruneLiveRateLimits(against: newerServer, now: baseNow)
        XCTAssertTrue(store.liveRateLimits.isEmpty)

        // resetUsageChipsState clears fallback usageSnapshot and sessionUsage too (server/token switch safety)
        store.usageSnapshot = newerServer
        store.dailyUsageSnapshot = newerServer
        store.resetUsageChipsState()
        XCTAssertNil(store.usageSnapshot)
        XCTAssertNil(store.dailyUsageSnapshot)
        XCTAssertTrue(store.sessionUsage.isEmpty)
        XCTAssertTrue(store.liveRateLimits.isEmpty)
    }

    func testExpiredServerWindowResetsAndCaseInsensitiveAccountOverlay() throws {
        let pastReset = "2026-12-10T11:00:00.000Z" // before baseNow (~11:26)
        let serverJSON = """
        {
          "period":"day",
          "byAccount":[
            {
              "account":"claude-max-1","vendor":"claude","providerId":"anthropic","label":"Claude Max 1",
              "status":"rejected","blocked":"five_hour","headroom":0.0,"calls":12,"totalTokens":100000,"estKrw":1000,
              "fiveHour":{"utilization":0.95,"usedPercent":95,"resetsAt":"\(pastReset)","alert":"blocked"},
              "sevenDay":{"utilization":0.20,"usedPercent":20,"resetsAt":"2026-12-16T18:00:00.000Z","alert":"none"},
              "lastReadingAt":"2026-12-10T10:55:00.000Z"
            }
          ]
        }
        """
        let report = UsageReport(try JSONDecoder().decode(JSONValue.self, from: Data(serverJSON.utf8)))
        let snapAfterReset = UsageChipsSnapshot.build(dailyReport: report, updatedAt: baseNow, now: baseNow)
        let claudeReset = try XCTUnwrap(snapAfterReset.chips.first { $0.family == .claude })
        // Expired 5h window cleared to 0% & unblocked; 7d (20%) becomes tightest!
        XCTAssertFalse(claudeReset.isBlocked)
        XCTAssertEqual(claudeReset.tightestWindow?.kind, .sevenDay)
        XCTAssertEqual(claudeReset.tightestWindow?.roundedPercent, 20)

        // Case-insensitive overlay merges into existing `claude-max-1` instead of creating duplicate row,
        // and does NOT inherit the expired `pastReset` timestamp.
        let mixedCaseReading = DevLiveRateLimitReading(
            vendor: .claude,
            account: "Claude-Max-1",
            status: "allowed",
            fiveHour: DevRateLimitWindowReading(utilization: 0.35, resetsAt: nil),
            at: baseNow.addingTimeInterval(-10)
        )
        let snapMerged = UsageChipsSnapshot.build(dailyReport: report, liveReadings: [mixedCaseReading.key: mixedCaseReading], updatedAt: baseNow, now: baseNow)
        let mergedClaude = try XCTUnwrap(snapMerged.chips.first { $0.family == .claude })
        XCTAssertEqual(mergedClaude.accounts.count, 1)
        XCTAssertEqual(mergedClaude.accounts.first?.fiveHour?.roundedPercent, 35)
        XCTAssertNil(mergedClaude.accounts.first?.fiveHour?.resetsAt)
    }

    func testLiveRecoveryWithoutStatusClearsRejectedState() throws {
        let futureReset = "2026-12-10T14:00:00.000Z"
        let serverJSON = """
        {
          "period":"day",
          "byAccount":[
            {
              "account":"claude-max-1","vendor":"claude","providerId":"anthropic","label":"Claude Max 1",
              "status":"rejected","blocked":"five_hour","headroom":0.0,"calls":12,"totalTokens":100000,"estKrw":1000,
              "fiveHour":{"utilization":1.0,"usedPercent":100,"resetsAt":"\(futureReset)","alert":"blocked"},
              "lastReadingAt":"2026-12-10T11:20:00.000Z"
            }
          ]
        }
        """
        let report = UsageReport(try JSONDecoder().decode(JSONValue.self, from: Data(serverJSON.utf8)))
        let initial = UsageChipsSnapshot.build(dailyReport: report, updatedAt: baseNow, now: baseNow)
        XCTAssertEqual(initial.chips.first?.percentText, "차단")
        XCTAssertTrue(initial.chips.first?.isBlocked == true)

        // Live SSE recovery omits `status` (nil) and reports 15% 5h usage after reset/recovery.
        let recovery = DevLiveRateLimitReading(
            vendor: .claude,
            account: "claude-max-1",
            status: nil,
            fiveHour: DevRateLimitWindowReading(utilization: 0.15, resetsAt: baseNow.addingTimeInterval(18000).timeIntervalSince1970),
            at: baseNow.addingTimeInterval(-5)
        )
        let recovered = UsageChipsSnapshot.build(
            dailyReport: report,
            liveReadings: [recovery.key: recovery],
            updatedAt: baseNow,
            now: baseNow
        )
        let chip = try XCTUnwrap(recovered.chips.first)
        XCTAssertFalse(chip.isBlocked)
        XCTAssertEqual(chip.level, .normal)
        XCTAssertEqual(chip.percentText, "15%")
        XCTAssertEqual(chip.accounts.first?.status, "allowed")
    }

    func testOverlayRouteStateDeepLinksFromAnyTabAndDismissNonce() {
        var state = UsageOverlayRouteState()
        // Opening usage-roster from any tab sets showUsageRoster without bumping its own dismissRosterNonce.
        let rosterNonce0 = state.dismissRosterNonce
        state.applyDeepLinkHost("usage-roster")
        XCTAssertTrue(state.showUsageRoster)
        XCTAssertFalse(state.showUsage)
        XCTAssertNil(state.pendingOverlay)
        XCTAssertEqual(state.dismissRosterNonce, rosterNonce0)

        // Switching to usage while roster sheet is open defers showUsage until roster dismisses (and never bumps dismissUsageNonce).
        let usageNonce1 = state.dismissUsageNonce
        let rosterNonce1 = state.dismissRosterNonce
        state.applyDeepLinkHost("usage")
        XCTAssertFalse(state.showUsageRoster)
        XCTAssertFalse(state.showUsage)
        XCTAssertEqual(state.pendingOverlay, .usage)
        XCTAssertEqual(state.dismissRosterNonce, rosterNonce1 + 1)
        XCTAssertEqual(state.dismissUsageNonce, usageNonce1)

        state.consumePendingOverlayAfterDismiss(dismissed: .usageRoster)
        XCTAssertTrue(state.showUsage)
        XCTAssertNil(state.pendingOverlay)

        // Opening usage-roster while usage sheet is open defers showUsageRoster until usage sheet dismisses.
        let usageNonce2 = state.dismissUsageNonce
        let rosterNonce2 = state.dismissRosterNonce
        state.applyDeepLinkHost("usage-roster")
        XCTAssertFalse(state.showUsage)
        XCTAssertFalse(state.showUsageRoster)
        XCTAssertEqual(state.pendingOverlay, .usageRoster)
        XCTAssertEqual(state.dismissUsageNonce, usageNonce2 + 1)
        XCTAssertEqual(state.dismissRosterNonce, rosterNonce2)

        state.consumePendingOverlayAfterDismiss(dismissed: .usage)
        XCTAssertTrue(state.showUsageRoster)
        XCTAssertNil(state.pendingOverlay)

        // Local macOS UsageScreen sheet open (`hasActiveLocalUsageSheet: true`) + axstudio://usage-roster defers until sheet dismisses.
        var macState = UsageOverlayRouteState()
        let macUsageNonce0 = macState.dismissUsageNonce
        macState.applyDeepLinkHost("usage-roster", hasActiveLocalUsageSheet: true)
        XCTAssertFalse(macState.showUsageRoster)
        XCTAssertEqual(macState.pendingOverlay, .usageRoster)
        XCTAssertEqual(macState.dismissUsageNonce, macUsageNonce0 + 1)
        macState.consumePendingOverlayAfterDismiss(dismissed: .usage)
        XCTAssertTrue(macState.showUsageRoster)

        // Re-sending axstudio://usage while local Mac usage sheet is already open must NOT dismiss it.
        let macUsageNonce1 = macState.dismissUsageNonce
        macState.showUsageRoster = false
        macState.applyDeepLinkHost("usage", hasActiveLocalUsageSheet: true)
        XCTAssertEqual(macState.dismissUsageNonce, macUsageNonce1)
        XCTAssertFalse(macState.showUsage)

        // Other local modal open (e.g. iPhone Approvals sheet) defers BOTH usage and usage-roster until onDismiss.
        var modalState = UsageOverlayRouteState()
        let otherNonce0 = modalState.dismissOtherModalsNonce
        modalState.applyDeepLinkHost("usage", hasActiveOtherModal: true)
        XCTAssertFalse(modalState.showUsage)
        XCTAssertEqual(modalState.pendingOverlay, .usage)
        XCTAssertEqual(modalState.dismissOtherModalsNonce, otherNonce0 + 1)
        modalState.consumePendingOverlayAfterDismiss(dismissed: .otherModal)
        XCTAssertTrue(modalState.showUsage)

        // Local sidebar popover open + axstudio://usage also defers until popover finishes dismissing.
        var sidebarState = UsageOverlayRouteState()
        sidebarState.applyDeepLinkHost("usage", hasActiveLocalRosterPopover: true)
        XCTAssertFalse(sidebarState.showUsage)
        XCTAssertEqual(sidebarState.pendingOverlay, .usage)
        sidebarState.consumePendingOverlayAfterDismiss(dismissed: .usageRoster)
        XCTAssertTrue(sidebarState.showUsage)

        // Navigating to any other section closes all overlays, clears pending handoff, and bumps all three nonces.
        let uN = state.dismissUsageNonce
        let rN = state.dismissRosterNonce
        let oN = state.dismissOtherModalsNonce
        state.applyDeepLinkHost("room")
        XCTAssertFalse(state.showUsage)
        XCTAssertFalse(state.showUsageRoster)
        XCTAssertNil(state.pendingOverlay)
        XCTAssertEqual(state.dismissUsageNonce, uN + 1)
        XCTAssertEqual(state.dismissRosterNonce, rN + 1)
        XCTAssertEqual(state.dismissOtherModalsNonce, oN + 1)
    }

    @MainActor
    func testIngestDailyUsageBumpsGenDoesNotClobber7dAndPrunesNilAccountLiveReading() throws {
        let store = DevStore { nil }
        let sevenDayJSON = """
        {
          "period":"7d",
          "totals":{"totalTokens":7000000,"estKrw":70000},
          "bySession":[{"sessionId":"s1","totalTokens":500000,"estKrw":5000,"turns":4}]
        }
        """
        let sevenDayReport = UsageReport(try JSONDecoder().decode(JSONValue.self, from: Data(sevenDayJSON.utf8)))
        store.usageSnapshot = sevenDayReport
        store.sessionUsage = sevenDayReport.sessionMap

        // Seed a nil-account live reading that matches the sole `claude-primary` account in the daily report.
        let staleLive = DevLiveRateLimitReading(
            vendor: .claude,
            account: nil,
            status: "allowed",
            fiveHour: DevRateLimitWindowReading(utilization: 0.55, resetsAt: nil),
            at: baseNow.addingTimeInterval(-120)
        )
        store.applyLiveRateLimit(staleLive, now: baseNow.addingTimeInterval(-120))
        XCTAssertEqual(store.liveRateLimits.count, 1)

        let dailyJSON = """
        {
          "period":"day",
          "totals":{"totalTokens":120000,"estKrw":1200},
          "byAccount":[
            {
              "account":"claude-primary","vendor":"claude","providerId":"anthropic","label":"Claude Primary",
              "status":"allowed","calls":5,"totalTokens":120000,"estKrw":1200,
              "fiveHour":{"utilization":0.22,"usedPercent":22,"alert":"none"},
              "lastReadingAt":"2026-12-10T11:25:50.000Z"
            }
          ]
        }
        """
        let dailyReport = UsageReport(try JSONDecoder().decode(JSONValue.self, from: Data(dailyJSON.utf8)))
        let prevGen = store.usageChipsGen
        store.ingestDailyUsageReport(dailyReport, now: baseNow)

        // Generation bumped (invalidates in-flight loadUsageChips), 7d snapshot untouched, nil-account live reading pruned.
        XCTAssertEqual(store.usageChipsGen, prevGen + 1)
        XCTAssertEqual(store.dailyUsageSnapshot?.totalTokens, 120000)
        XCTAssertEqual(store.usageSnapshot?.period, "7d")
        XCTAssertEqual(store.usageSnapshot?.totalTokens, 7000000)
        XCTAssertEqual(store.sessionUsage["s1"]?.totalTokens, 500000)
        XCTAssertTrue(store.liveRateLimits.isEmpty)
    }

    @MainActor
    func testLoadUsageChipsGenerationRaceDropsStaleResponse() async throws {
        let cfg = URLSessionConfiguration.ephemeral
        cfg.protocolClasses = [DelayedUsageStubProtocol.self]
        let session = URLSession(configuration: cfg)
        let client = APIClient(
            config: ServerConfig(baseURL: URL(string: "http://127.0.0.1:1")!, token: "t", deviceId: "d", deviceName: "test"),
            session: session
        )
        let store = DevStore { client }

        let task = Task { await store.loadUsageChips(force: true) }
        try await Task.sleep(for: .milliseconds(40))
        // While loadUsageChips is in-flight, ingest a newer daily report from UsageScreen.
        let newerJSON = """
        {"period":"day","totals":{"totalTokens":999000,"estKrw":9990},"byAccount":[]}
        """
        let newer = UsageReport(try JSONDecoder().decode(JSONValue.self, from: Data(newerJSON.utf8)))
        store.ingestDailyUsageReport(newer, now: baseNow)

        await task.value
        // Older in-flight response (totalTokens: 111) must NOT overwrite newer ingested report (999000).
        XCTAssertEqual(store.dailyUsageSnapshot?.totalTokens, 999000)
        XCTAssertNil(store.usageRefreshError)
    }

    func testSevenDayFallbackTotalsMatchProviderRowsAndZeroTokenLabel() throws {
        let json = """
        {
          "period":"7d",
          "totals":{"totalTokens":3500000,"estKrw":35000},
          "windows":{"today":{"totalTokens":200000,"estKrw":2000}},
          "byAccount":[
            {"account":"agy-cli","vendor":"agy","providerId":"antigravity","label":"Antigravity","calls":0,"totalTokens":0,"estKrw":0}
          ]
        }
        """
        let fallback = UsageReport(try JSONDecoder().decode(JSONValue.self, from: Data(json.utf8)))
        let snap = UsageChipsSnapshot.build(dailyReport: nil, fallbackReport: fallback, updatedAt: baseNow, now: baseNow)
        XCTAssertFalse(snap.periodIsDaily)
        // Must use 7d totals (3.5M / 35k) rather than todayWindow (200k / 2k) to stay consistent with "누적" and 7d rows.
        XCTAssertEqual(snap.todayTokens, 3500000)
        XCTAssertEqual(snap.todayEstKrw, 35000)
        let agy = try XCTUnwrap(snap.chips.first { $0.family == .agy })
        XCTAssertEqual(agy.percentText, "0 tok")

        // Dynamic Type scaling expands estimated width specs cleanly so narrow containers collapse earlier.
        let normalSpec = UsageChipsLayout.estimatedWidthSpec(for: agy, fontScale: 1.0)
        let largeSpec = UsageChipsLayout.estimatedWidthSpec(for: agy, fontScale: 1.45)
        XCTAssertGreaterThan(largeSpec.detailedWidth, normalSpec.detailedWidth)
        XCTAssertGreaterThan(largeSpec.compactWidth, normalSpec.compactWidth)
    }

    @MainActor
    func testRetainResetReleasePollingLifecycle() {
        let cfg = URLSessionConfiguration.ephemeral
        cfg.protocolClasses = [CancelledStubProtocol.self]
        let client = APIClient(
            config: ServerConfig(baseURL: URL(string: "http://127.0.0.1:1")!, token: "t", deviceId: "d", deviceName: "test"),
            session: URLSession(configuration: cfg)
        )
        let store = DevStore { client }

        XCTAssertFalse(store.isUsageChipsPollingActive)
        store.retainUsageChipsPolling(triggerImmediate: false)
        XCTAssertTrue(store.isUsageChipsPollingActive)

        // Token/server change calls resetUsageChipsState while observer is still mounted: polling must stay alive!
        store.resetUsageChipsState()
        XCTAssertTrue(store.isUsageChipsPollingActive)

        // Second observer shares the loop; releasing one keeps polling alive, releasing the last stops it.
        store.retainUsageChipsPolling(triggerImmediate: false)
        store.releaseUsageChipsPolling()
        XCTAssertTrue(store.isUsageChipsPollingActive)
        store.releaseUsageChipsPolling()
        XCTAssertFalse(store.isUsageChipsPollingActive)
    }

    func testGoogleVendorLiveReadingMapsToGeminiAndEpochAtDecodes() throws {
        let epochMs = Int64(baseNow.addingTimeInterval(-20).timeIntervalSince1970 * 1000)
        let raw = """
        {"vendor":"google","account":"gemini-new","fiveHour":{"utilization":0.42},"at":\(epochMs)}
        """
        let reading = try AXJSON.decoder.decode(DevLiveRateLimitReading.self, from: Data(raw.utf8))
        XCTAssertEqual(reading.rawVendor, "google")
        XCTAssertEqual(reading.at?.timeIntervalSince1970 ?? 0, Double(epochMs) / 1000.0, accuracy: 1.0)

        let snap = UsageChipsSnapshot.build(
            dailyReport: nil,
            liveReadings: [reading.key: reading],
            updatedAt: baseNow,
            now: baseNow
        )
        let agyChip = try XCTUnwrap(snap.chips.first { $0.family == .agy })
        let acct = try XCTUnwrap(agyChip.accounts.first)
        XCTAssertEqual(acct.vendor, .gemini)
        XCTAssertEqual(acct.fiveHour?.roundedPercent, 42)
    }

    func testFamilyTightestWindowTiePrefersPendingResetOverNilReset() throws {
        let futureReset = "2026-12-10T14:00:00.000Z"
        let json = """
        {
          "period":"day",
          "byAccount":[
            {
              "account":"claude-a","vendor":"claude","providerId":"anthropic","label":"Claude A",
              "fiveHour":{"utilization":0.45,"usedPercent":45,"alert":"none"}
            },
            {
              "account":"claude-b","vendor":"claude","providerId":"anthropic","label":"Claude B",
              "fiveHour":{"utilization":0.45,"usedPercent":45,"resetsAt":"\(futureReset)","alert":"none"}
            }
          ]
        }
        """
        let report = UsageReport(try JSONDecoder().decode(JSONValue.self, from: Data(json.utf8)))
        let snap = UsageChipsSnapshot.build(dailyReport: report, updatedAt: baseNow, now: baseNow)
        let claude = try XCTUnwrap(snap.chips.first { $0.family == .claude })
        XCTAssertNotNil(claude.tightestWindow?.resetsAt)
    }

    @MainActor
    func testResetUsageChipsStateIfTokenChangedPreservesStateOnSecondWindow() throws {
        let store = DevStore { nil }
        XCTAssertTrue(store.resetUsageChipsStateIfTokenChanged("tok-A"))

        let dailyJSON = """
        {"period":"day","totals":{"totalTokens":555000,"estKrw":5500},"byAccount":[]}
        """
        let daily = UsageReport(try JSONDecoder().decode(JSONValue.self, from: Data(dailyJSON.utf8)))
        store.ingestDailyUsageReport(daily, now: baseNow)
        let live = DevLiveRateLimitReading(
            vendor: .claude,
            account: "claude-a",
            status: "allowed",
            fiveHour: DevRateLimitWindowReading(utilization: 0.4, resetsAt: nil),
            at: baseNow.addingTimeInterval(-10)
        )
        store.applyLiveRateLimit(live, now: baseNow)
        let genBefore = store.usageChipsGen

        // Opening a second macOS window re-runs task(id: token) with the SAME token -> returns false and preserves all state!
        XCTAssertFalse(store.resetUsageChipsStateIfTokenChanged("tok-A"))
        XCTAssertEqual(store.dailyUsageSnapshot?.totalTokens, 555000)
        XCTAssertEqual(store.liveRateLimits.count, 1)
        XCTAssertEqual(store.usageChipsGen, genBefore)

        // Actually switching server token -> returns true, clears cached state & live limits, and bumps gen.
        XCTAssertTrue(store.resetUsageChipsStateIfTokenChanged("tok-B"))
        XCTAssertNil(store.dailyUsageSnapshot)
        XCTAssertTrue(store.liveRateLimits.isEmpty)
        XCTAssertGreaterThan(store.usageChipsGen, genBefore)

        // All 6 families resolve to bundled AXCore Vendor cases for consistent AgentLogo rendering.
        XCTAssertEqual(UsageProviderFamily.deepseek.vendor, .deepseek)
        XCTAssertEqual(UsageProviderFamily.kimi.vendor, .kimi)
        XCTAssertEqual(UsageProviderFamily.opencode.vendor, .opencode)
    }

    func testExpiredRejectedLiveSSEReadingDoesNotResurrectBlockedState() throws {
        let pastReset = "2026-12-10T11:20:00.000Z" // before baseNow (11:26)
        let futureReset = "2026-12-16T18:00:00.000Z"
        let serverJSON = """
        {
          "period":"day",
          "byAccount":[
            {
              "account":"claude-max-1","vendor":"claude","providerId":"anthropic","label":"Claude Max 1",
              "status":"rejected","blocked":"five_hour","headroom":0.0,"calls":10,"totalTokens":100000,"estKrw":1000,
              "fiveHour":{"utilization":1.0,"usedPercent":100,"resetsAt":"\(pastReset)","alert":"blocked"},
              "sevenDay":{"utilization":0.30,"usedPercent":30,"resetsAt":"\(futureReset)","alert":"none"},
              "lastReadingAt":"2026-12-10T11:10:00.000Z"
            }
          ]
        }
        """
        let report = UsageReport(try JSONDecoder().decode(JSONValue.self, from: Data(serverJSON.utf8)))

        // Case 1: Live SSE reading whose ONLY window (5h) has already passed resetsAt, with status="rejected".
        let expiredOnly = DevLiveRateLimitReading(
            vendor: .claude,
            account: "claude-max-1",
            status: "rejected",
            fiveHour: DevRateLimitWindowReading(utilization: 1.0, resetsAt: baseNow.addingTimeInterval(-300).timeIntervalSince1970),
            at: baseNow.addingTimeInterval(-400)
        )
        let snap1 = UsageChipsSnapshot.build(
            dailyReport: report,
            liveReadings: [expiredOnly.key: expiredOnly],
            updatedAt: baseNow,
            now: baseNow
        )
        let chip1 = try XCTUnwrap(snap1.chips.first { $0.family == .claude })
        XCTAssertFalse(chip1.isBlocked)
        XCTAssertEqual(chip1.percentText, "30%")

        // Case 2: Live SSE reading with expired blocked 5h + valid healthy 7d (35%) and status="rejected".
        let mixedExpired = DevLiveRateLimitReading(
            vendor: .claude,
            account: "claude-max-1",
            status: "rejected",
            fiveHour: DevRateLimitWindowReading(utilization: 1.0, resetsAt: baseNow.addingTimeInterval(-300).timeIntervalSince1970),
            sevenDay: DevRateLimitWindowReading(utilization: 0.35, resetsAt: baseNow.addingTimeInterval(86400).timeIntervalSince1970),
            at: baseNow.addingTimeInterval(-400)
        )
        let snap2 = UsageChipsSnapshot.build(
            dailyReport: report,
            liveReadings: [mixedExpired.key: mixedExpired],
            updatedAt: baseNow,
            now: baseNow
        )
        let chip2 = try XCTUnwrap(snap2.chips.first { $0.family == .claude })
        XCTAssertFalse(chip2.isBlocked)
        XCTAssertEqual(chip2.percentText, "35%")
    }

    @MainActor
    func testOutOfOrderLiveSSEReadingDoesNotOverwriteNewerReading() {
        let store = DevStore { nil }
        let newer = DevLiveRateLimitReading(
            vendor: .claude,
            account: "claude-a",
            status: "allowed",
            fiveHour: DevRateLimitWindowReading(utilization: 0.25, resetsAt: nil),
            at: baseNow.addingTimeInterval(-10)
        )
        let olderReplay = DevLiveRateLimitReading(
            vendor: .claude,
            account: "claude-a",
            status: "rejected",
            fiveHour: DevRateLimitWindowReading(utilization: 0.99, resetsAt: nil),
            at: baseNow.addingTimeInterval(-120)
        )
        store.applyLiveRateLimit(newer, now: baseNow)
        store.applyLiveRateLimit(olderReplay, now: baseNow)
        XCTAssertEqual(store.liveRateLimits[newer.key]?.fiveHour?.utilization, 0.25)
        XCTAssertEqual(store.liveRateLimits[newer.key]?.status, "allowed")
    }

    func testOnlineInitialFetchErrorIsNotReportedAsOffline() {
        let f = UsageFreshness.compute(
            updatedAt: nil,
            isOnline: true,
            hasRefreshError: true,
            now: baseNow
        )
        XCTAssertEqual(f, .loadFailed)
        XCTAssertFalse(f.isOffline)
        XCTAssertTrue(f.isLoadFailed)
        XCTAssertTrue(f.isStaleOrOffline)
        XCTAssertEqual(f.shortLabel, "불러오기 실패")

        let loading = UsageFreshness.compute(
            updatedAt: nil,
            isOnline: true,
            hasRefreshError: false,
            now: baseNow
        )
        XCTAssertEqual(loading, .neverLoaded)

        let offline = UsageFreshness.compute(
            updatedAt: nil,
            isOnline: false,
            hasRefreshError: true,
            now: baseNow
        )
        XCTAssertEqual(offline, .offline(minutes: nil))
        XCTAssertTrue(offline.isOffline)
    }

    func testMostConstrainedOnlyAccountPopulatesWindowResetsExpiredBlockAndGoogleVendorMapsToGemini() throws {
        let pastReset = "2026-12-10T11:00:00.000Z" // before baseNow (~11:26)
        let json = """
        {
          "period":"day",
          "byAccount":[
            {
              "account":"gemini-mc","vendor":"google","providerId":"google","label":"Google AI Pro",
              "status":"allowed","calls":4,"totalTokens":120000,"estKrw":900,
              "mostConstrained":{"window":"five_hour","utilization":0.64,"usedPercent":64,"alert":"none"}
            },
            {
              "account":"codex-mc-expired","vendor":"codex","providerId":"openai","label":"Codex MC",
              "status":"rejected","blocked":"five_hour","calls":2,"totalTokens":50000,"estKrw":500,
              "mostConstrained":{"window":"five_hour","utilization":1.0,"usedPercent":100,"resetsAt":"\(pastReset)","alert":"blocked"}
            }
          ]
        }
        """
        let report = UsageReport(try JSONDecoder().decode(JSONValue.self, from: Data(json.utf8)))
        let snap = UsageChipsSnapshot.build(dailyReport: report, updatedAt: baseNow, now: baseNow)
        let agy = try XCTUnwrap(snap.chips.first { $0.family == .agy })
        let acct = try XCTUnwrap(agy.accounts.first)
        XCTAssertEqual(acct.vendor, .gemini)
        XCTAssertTrue(acct.hasQuotaWindow)
        XCTAssertEqual(acct.fiveHour?.roundedPercent, 64)
        XCTAssertEqual(agy.percentText, "64%")

        // Expired mostConstrained-only account must also clear blocked/rejected state!
        let codex = try XCTUnwrap(snap.chips.first { $0.family == .codex })
        XCTAssertFalse(codex.isBlocked)
        XCTAssertEqual(codex.percentText, "0%")
    }

    func testUndatedSSEReplayNeverBeatsDatedServerAndSevenDayFallbackDoesNotFakeLiveFreshness() throws {
        let serverJSON = """
        {
          "period":"week",
          "until":"2026-12-10T11:26:00.000Z",
          "byAccount":[
            {
              "account":"claude-max","vendor":"claude","providerId":"anthropic","label":"Claude Max",
              "status":"allowed","calls":5,"totalTokens":100000,"estKrw":900,
              "fiveHour":{"utilization":0.25,"usedPercent":25,"resetsAt":"2026-12-10T14:00:00.000Z","alert":"none"},
              "lastReadingAt":"2026-12-10T11:20:00.000Z"
            }
          ]
        }
        """
        let weekReport = UsageReport(try JSONDecoder().decode(JSONValue.self, from: Data(serverJSON.utf8)))
        // 7-day fallback with `dailyReport == nil` and `updatedAt == nil` must NOT report `.live` ("방금 갱신").
        let fallbackOnly = UsageChipsSnapshot.build(
            dailyReport: nil,
            fallbackReport: weekReport,
            updatedAt: nil,
            isOnline: true,
            hasRefreshError: false,
            now: baseNow
        )
        XCTAssertEqual(fallbackOnly.freshness, .neverLoaded)
        let fallbackErr = UsageChipsSnapshot.build(
            dailyReport: nil,
            fallbackReport: weekReport,
            updatedAt: nil,
            isOnline: true,
            hasRefreshError: true,
            now: baseNow
        )
        XCTAssertEqual(fallbackErr.freshness, .loadFailed)

        // Undated SSE replay (`at == nil`, `receivedAt == baseNow`) must NOT overwrite a dated server reading or show `isLiveReading`.
        let undatedReplay = DevLiveRateLimitReading(
            vendor: .claude,
            account: "claude-max",
            status: "rejected",
            fiveHour: DevRateLimitWindowReading(utilization: 1.0, resetsAt: baseNow.addingTimeInterval(3600).timeIntervalSince1970),
            at: nil,
            receivedAt: baseNow
        )
        let snap = UsageChipsSnapshot.build(
            dailyReport: weekReport,
            liveReadings: [undatedReplay.key: undatedReplay],
            updatedAt: baseNow,
            now: baseNow
        )
        let claude = try XCTUnwrap(snap.chips.first { $0.family == .claude })
        XCTAssertEqual(claude.percentText, "25%")
        XCTAssertFalse(claude.isBlocked)
        XCTAssertFalse(claude.isLiveReading)
    }

    func testOverlayRouteStateDismissAllAndRequestNonceReFire() {
        var state = UsageOverlayRouteState()
        state.applyDeepLinkHost("usage")
        let req1 = state.usageRequestNonce
        XCTAssertTrue(state.showUsage)
        XCTAssertGreaterThan(req1, 0)

        // Second request while `showUsage` is still true (e.g. previous target scene closed before consuming)
        // must still bump `usageRequestNonce` so active scenes observe the new request.
        state.applyDeepLinkHost("usage", hasActiveLocalUsageSheet: false)
        XCTAssertEqual(state.usageRequestNonce, req1 + 1)

        // `dismissAllOverlays()` (used by open(room:), open(dev:), handoff, and pair deep links)
        // clears all flags/pending overlays and bumps every dismiss nonce.
        state.pendingOverlay = .usageRoster
        state.showUsageRoster = true
        state.focusedFamily = .codex
        let uN = state.dismissUsageNonce
        let rN = state.dismissRosterNonce
        let oN = state.dismissOtherModalsNonce
        state.dismissAllOverlays()
        XCTAssertFalse(state.showUsage)
        XCTAssertFalse(state.showUsageRoster)
        XCTAssertNil(state.focusedFamily)
        XCTAssertNil(state.pendingOverlay)
        XCTAssertEqual(state.dismissUsageNonce, uN + 1)
        XCTAssertEqual(state.dismissRosterNonce, rN + 1)
        XCTAssertEqual(state.dismissOtherModalsNonce, oN + 1)

        // "pair" host also dismisses active usage/roster overlays cleanly.
        state.applyDeepLinkHost("usage-roster")
        let rN2 = state.dismissRosterNonce
        let uN2 = state.dismissUsageNonce
        state.applyDeepLinkHost("pair")
        XCTAssertFalse(state.showUsageRoster)
        XCTAssertEqual(state.dismissRosterNonce, rN2 + 1)
        XCTAssertEqual(state.dismissUsageNonce, uN2 + 1)
    }

    @MainActor
    func testFourCompactChipsFitSidebar235ptAndExpiredSSEIsDroppedOnIngest() {
        let json = """
        {
          "period":"day",
          "byAccount":[
            {"account":"claude-1","vendor":"claude","providerId":"anthropic","label":"Claude","fiveHour":{"utilization":0.93,"usedPercent":93,"alert":"over"}},
            {"account":"codex-1","vendor":"codex","providerId":"openai","label":"Codex","sevenDay":{"utilization":0.78,"usedPercent":78,"alert":"approaching"}},
            {"account":"agy-1","vendor":"agy","providerId":"google","label":"agy","fiveHour":{"utilization":0.31,"usedPercent":31,"alert":"none"}}
          ],
          "byProvider":[
            {"providerId":"deepseek","label":"DeepSeek","calls":18,"totalTokens":240000,"costKrw":1200,"estKrw":1200}
          ]
        }
        """
        let report = UsageReport(try! JSONDecoder().decode(JSONValue.self, from: Data(json.utf8)))
        let snap = UsageChipsSnapshot.build(dailyReport: report, updatedAt: baseNow, now: baseNow)
        let specs = snap.chips.map { UsageChipsLayout.estimatedWidthSpec(for: $0, fontScale: 1.0) }
        let layout = UsageChipsLayout.choose(availableWidth: 235, chips: specs, chipGap: 5, overflowChipWidth: 32)
        XCTAssertEqual(layout.mode, .compact)
        XCTAssertEqual(layout.visibleIds.count, 4)
        XCTAssertTrue(layout.collapsedIds.isEmpty)

        // Already-expired SSE (>600s old) must be ignored at ingest so it never stamps `usageUpdatedAt`.
        let store = DevStore(client: { nil })
        let expired = DevLiveRateLimitReading(
            vendor: .claude,
            account: "claude-1",
            status: "allowed",
            fiveHour: DevRateLimitWindowReading(utilization: 0.5),
            at: baseNow.addingTimeInterval(-601)
        )
        store.applyLiveRateLimit(expired, now: baseNow)
        XCTAssertTrue(store.liveRateLimits.isEmpty)
        XCTAssertNil(store.usageUpdatedAt)
    }

    @MainActor
    func testMultiAccountPreferredCapacityHotSeatAndInFlightIngestGuard() async throws {
        // 1) Two Claude seats: preferred seat at 24% (headroom 1.6) + hot seat at 93% (headroom 0.1)
        // -> chip shows 24% (.normal), hasHotSeat == true (.danger), and tooltip mentions the 93% seat.
        let json = """
        {
          "period":"day",
          "byAccount":[
            {
              "account":"claude-main","vendor":"claude","providerId":"anthropic","label":"Claude Max · 개인",
              "status":"allowed","headroom":0.15,"calls":21,"totalTokens":540000,"estKrw":3100,
              "fiveHour":{"utilization":0.93,"usedPercent":93,"resetsAt":"2026-12-10T12:10:00.000Z","alert":"over"}
            },
            {
              "account":"claude-backup","vendor":"claude","providerId":"anthropic","label":"Claude Max · 보조",
              "status":"allowed","headroom":1.6,"calls":9,"totalTokens":190000,"estKrw":1200,
              "fiveHour":{"utilization":0.24,"usedPercent":24,"resetsAt":"2026-12-10T14:40:00.000Z","alert":"none"}
            }
          ]
        }
        """
        let report = UsageReport(try JSONDecoder().decode(JSONValue.self, from: Data(json.utf8)))
        let snap = UsageChipsSnapshot.build(dailyReport: report, updatedAt: baseNow, now: baseNow)
        let claude = try XCTUnwrap(snap.chips.first { $0.family == .claude })
        XCTAssertEqual(claude.preferredAccountId, "claude-backup")
        XCTAssertEqual(claude.tightestWindow?.roundedPercent, 24)
        XCTAssertEqual(claude.percentText, "24%")
        XCTAssertEqual(claude.level, .normal)
        XCTAssertTrue(claude.hasHotSeat)
        XCTAssertEqual(claude.hotSeatLevel, .danger)
        XCTAssertTrue(claude.tooltipText(now: baseNow, freshness: .live).contains("Claude Max · 개인 93%"))

        // 2) `ingestDailyUsageReport` bumps `usageChipsGen` so an in-flight older `loadUsageChips` response is ignored.
        let cfg = URLSessionConfiguration.ephemeral
        cfg.protocolClasses = [DelayedUsageStubProtocol.self]
        let session = URLSession(configuration: cfg)
        let client = APIClient(
            config: ServerConfig(baseURL: URL(string: "http://127.0.0.1:1")!, token: "tok", deviceId: "d", deviceName: "dev"),
            session: session
        )
        let store = DevStore(client: { client })
        let inflight = Task { await store.loadUsageChips(force: true) }
        try await Task.sleep(for: .milliseconds(30))
        let fresher = UsageReport(try JSONDecoder().decode(JSONValue.self, from: Data(#"{"period":"day","totals":{"totalTokens":999000,"estKrw":9900},"byAccount":[]}"#.utf8)))
        store.ingestDailyUsageReport(fresher, now: baseNow)
        await inflight.value
        XCTAssertEqual(store.dailyUsageSnapshot?.totalTokens, 999_000, "Late response from earlier loadUsageChips must not overwrite ingested report")

        // 3) Future server SSE `at` is clamped to `now` so freshness never freezes in the future.
        store.applyLiveRateLimit(
            DevLiveRateLimitReading(
                vendor: .claude,
                account: "claude-backup",
                status: "allowed",
                fiveHour: DevRateLimitWindowReading(utilization: 0.3),
                at: baseNow.addingTimeInterval(3600)
            ),
            now: baseNow
        )
        XCTAssertEqual(store.usageUpdatedAt, baseNow)

        // 4) Switching token while poll observers are mounted restarts polling loop cleanly.
        store.retainUsageChipsPolling(triggerImmediate: false)
        XCTAssertTrue(store.resetUsageChipsStateIfTokenChanged("tok-new"))
        XCTAssertTrue(store.isUsageChipsPollingActive)
        store.releaseUsageChipsPolling()
        XCTAssertFalse(store.isUsageChipsPollingActive)
    }

    func testAlertThresholdsHeadroomInvalidationOnResetAndSSESpikeAndDuplicateLabels() throws {
        // 1) Server alert signals unify UsageScreen & chip urgency tiers alongside 70/90 thresholds.
        XCTAssertEqual(UsageChipLevel.from(usedPercent: 60, isBlocked: false, alert: "approaching"), .warn)
        XCTAssertEqual(UsageChipLevel.from(usedPercent: 75, isBlocked: false, alert: "none"), .warn)
        XCTAssertEqual(UsageChipLevel.from(usedPercent: 85, isBlocked: false, alert: "over"), .danger)
        XCTAssertEqual(UsageChipLevel.from(usedPercent: 50, isBlocked: false, alert: "blocked"), .danger)
        XCTAssertEqual(UsageChipLevel.from(usedPercent: 40, isBlocked: false, alert: "none"), .normal)

        // 2) Window reset clears stale headroom (0.0 -> nil) and duplicate labels are disambiguated with account id.
        let pastReset = "2026-12-10T11:00:00.000Z"
        let futureReset = "2026-12-10T15:00:00.000Z"
        let json = """
        {
          "period":"day",
          "byAccount":[
            {
              "account":"claude-1","vendor":"claude","providerId":"anthropic","label":"Claude Max",
              "status":"rejected","blocked":"five_hour","headroom":0.0,"calls":10,"totalTokens":100000,"estKrw":1000,
              "fiveHour":{"utilization":1.0,"usedPercent":100,"resetsAt":"\(pastReset)","alert":"blocked"},
              "lastReadingAt":"2026-12-10T10:50:00.000Z"
            },
            {
              "account":"claude-2","vendor":"claude","providerId":"anthropic","label":"Claude Max",
              "status":"allowed","headroom":0.9,"calls":5,"totalTokens":50000,"estKrw":500,
              "fiveHour":{"utilization":0.50,"usedPercent":50,"resetsAt":"\(futureReset)","alert":"none"},
              "lastReadingAt":"2026-12-10T11:20:00.000Z"
            }
          ]
        }
        """
        let report = UsageReport(try JSONDecoder().decode(JSONValue.self, from: Data(json.utf8)))
        let snapReset = UsageChipsSnapshot.build(dailyReport: report, updatedAt: baseNow, now: baseNow)
        let claudeReset = try XCTUnwrap(snapReset.chips.first { $0.family == .claude })
        let acct1 = try XCTUnwrap(claudeReset.accounts.first { $0.id == "claude-1" })
        let acct2 = try XCTUnwrap(claudeReset.accounts.first { $0.id == "claude-2" })
        XCTAssertNil(acct1.headroom, "Expired window reset must clear stale 0.0 headroom")
        XCTAssertEqual(acct1.label, "Claude Max (claude-1)")
        XCTAssertEqual(acct2.label, "Claude Max (claude-2)")
        // Reset seat at 0% beats 50% seat even though claude-2 still carries headroom 0.9.
        XCTAssertEqual(claudeReset.preferredAccountId, "claude-1")
        XCTAssertEqual(claudeReset.percentText, "0%")

        // 3) Live SSE spike on preferred seat (24% -> 96%) invalidates stale headroom (1.6 -> nil)
        // and immediately flips router preference & family chip to the healthier 50% seat.
        let twoSeatsJSON = """
        {
          "period":"day",
          "byAccount":[
            {
              "account":"claude-a","vendor":"claude","providerId":"anthropic","label":"Claude A",
              "status":"allowed","headroom":1.6,"calls":5,"totalTokens":50000,"estKrw":500,
              "fiveHour":{"utilization":0.24,"usedPercent":24,"resetsAt":"\(futureReset)","alert":"none"},
              "lastReadingAt":"2026-12-10T11:20:00.000Z"
            },
            {
              "account":"claude-b","vendor":"claude","providerId":"anthropic","label":"Claude B",
              "status":"allowed","headroom":0.9,"calls":5,"totalTokens":50000,"estKrw":500,
              "fiveHour":{"utilization":0.50,"usedPercent":50,"resetsAt":"\(futureReset)","alert":"none"},
              "lastReadingAt":"2026-12-10T11:20:00.000Z"
            }
          ]
        }
        """
        let baseReport = UsageReport(try JSONDecoder().decode(JSONValue.self, from: Data(twoSeatsJSON.utf8)))
        let spike = DevLiveRateLimitReading(
            vendor: .claude,
            account: "claude-a",
            status: "allowed",
            fiveHour: DevRateLimitWindowReading(utilization: 0.96, resetsAt: baseNow.addingTimeInterval(3600).timeIntervalSince1970),
            at: baseNow.addingTimeInterval(-5)
        )
        let snapSpike = UsageChipsSnapshot.build(
            dailyReport: baseReport,
            liveReadings: [spike.key: spike],
            updatedAt: baseNow,
            now: baseNow
        )
        let claudeSpike = try XCTUnwrap(snapSpike.chips.first { $0.family == .claude })
        let spikedA = try XCTUnwrap(claudeSpike.accounts.first { $0.id == "claude-a" })
        XCTAssertNil(spikedA.headroom, "Live SSE window update must invalidate stale server headroom")
        XCTAssertEqual(claudeSpike.preferredAccountId, "claude-b")
        XCTAssertEqual(claudeSpike.percentText, "50%")
        XCTAssertEqual(claudeSpike.level, .normal)
        XCTAssertTrue(claudeSpike.hasHotSeat)
        XCTAssertEqual(claudeSpike.hotSeatLevel, .danger)
    }

    // MARK: - 14. R16 regressions: approvals/more deep links, undated SSE status bar, cross-provider same id, unsupported vendor & alert propagation

    func testApprovalsAndPairPreserveOtherModalsWhileMoreDismissesAll() {
        var state = UsageOverlayRouteState(showUsage: true, showUsageRoster: true, pendingOverlay: .usage)
        let prevOtherNonce = state.dismissOtherModalsNonce
        state.applyDeepLinkHost("approvals", hasActiveLocalRosterPopover: true, hasActiveLocalUsageSheet: true, hasActiveOtherModal: false)
        XCTAssertFalse(state.showUsage)
        XCTAssertFalse(state.showUsageRoster)
        XCTAssertNil(state.pendingOverlay)
        XCTAssertEqual(state.dismissUsageNonce, 1)
        XCTAssertEqual(state.dismissRosterNonce, 1)
        XCTAssertEqual(state.dismissOtherModalsNonce, prevOtherNonce, "axstudio://approvals must not bump dismissOtherModalsNonce and kill its own sheet")

        state.showUsage = true
        state.applyDeepLinkHost("pair")
        XCTAssertFalse(state.showUsage)
        XCTAssertEqual(state.dismissOtherModalsNonce, prevOtherNonce, "axstudio://pair must not bump dismissOtherModalsNonce")

        state.showUsage = true
        state.showUsageRoster = true
        state.applyDeepLinkHost("more")
        XCTAssertFalse(state.showUsage)
        XCTAssertFalse(state.showUsageRoster)
        XCTAssertEqual(state.dismissOtherModalsNonce, prevOtherNonce + 1, "axstudio://more must dismiss all overlays")
    }

    @MainActor
    func testUndatedLiveSSEReadingUpdatesUndatedStatusBarExpiresAfterTenMinutesAndNeverBeatsDatedServer() throws {
        let now = baseNow
        // 1) Server row WITHOUT lastReadingAt: undated SSE reading applies and expires after 10 minutes via `receivedAt`.
        let undatedReportJSON = """
        {
          "period": "7d",
          "byAccount": [
            {
              "account": "claude-main",
              "vendor": "claude",
              "providerId": "anthropic",
              "label": "Claude Main",
              "fiveHour": { "usedPercent": 30, "resetsAt": "\(iso(now.addingTimeInterval(3600)))", "alert": "none" }
            }
          ]
        }
        """
        let undatedReport = UsageReport(try JSONDecoder().decode(JSONValue.self, from: Data(undatedReportJSON.utf8)))
        let store = DevStore(client: { nil }, cacheURL: nil)
        store.usageSnapshot = undatedReport

        let undated = DevLiveRateLimitReading(
            vendor: .claude,
            account: "claude-main",
            status: "allowed_warning",
            fiveHour: DevRateLimitWindowReading(utilization: 0.91, resetsAt: now.addingTimeInterval(1800)),
            at: nil
        )
        store.applyLiveRateLimit(undated, now: now)
        let liveBar = store.usageStatusBar(now: now.addingTimeInterval(30))
        XCTAssertEqual(liveBar.tightest?.usedPercent, 91, "Undated SSE reading must surface against undated server rows")
        XCTAssertEqual(liveBar.tightest?.isLiveReading, true)

        // After 10 minutes (>600s), `receivedAt` expiry drops it from both status bar and pruning.
        let afterTenMin = now.addingTimeInterval(605)
        let expiredBar = store.usageStatusBar(now: afterTenMin)
        XCTAssertEqual(expiredBar.tightest?.usedPercent, 30)
        XCTAssertEqual(expiredBar.tightest?.isLiveReading, false)
        store.pruneStaleLiveRateLimits(against: undatedReport, now: afterTenMin)
        XCTAssertTrue(store.liveRateLimits.isEmpty)

        // 2) Server row WITH lastReadingAt: undated SSE reading must NOT overwrite dated server row and is pruned on refresh
        //    (keeping UsageStatusBarSnapshot 100% consistent with UsageChipsSnapshot).
        let datedReportJSON = """
        {
          "period": "7d",
          "byAccount": [
            {
              "account": "claude-main",
              "vendor": "claude",
              "providerId": "anthropic",
              "label": "Claude Main",
              "fiveHour": { "usedPercent": 30, "resetsAt": "\(iso(now.addingTimeInterval(3600)))", "alert": "none" },
              "lastReadingAt": "\(iso(now.addingTimeInterval(-120)))"
            }
          ]
        }
        """
        let datedReport = UsageReport(try JSONDecoder().decode(JSONValue.self, from: Data(datedReportJSON.utf8)))
        store.usageSnapshot = datedReport
        store.applyLiveRateLimit(undated, now: now)
        let barVsDated = store.usageStatusBar(now: now.addingTimeInterval(10))
        XCTAssertEqual(barVsDated.tightest?.usedPercent, 30, "Undated SSE replay must never beat a dated server snapshot")
        XCTAssertEqual(barVsDated.tightest?.isLiveReading, false)
        store.pruneStaleLiveRateLimits(against: datedReport, now: now.addingTimeInterval(10))
        XCTAssertTrue(store.liveRateLimits.isEmpty, "pruneStaleLiveRateLimits must prune undated reading against dated server report")
    }

    func testUnsupportedSSEVendorRejectedAndZeroResetsAtBecomesNil() throws {
        // Unsupported vendor must fail decoding rather than falling back to .claude and polluting Claude limits.
        let unknownMsg = SSEMessage(
            event: "rate_limit",
            id: nil,
            data: #"{"reading":{"vendor":"mistral","account":"main","status":"rejected","fiveHour":{"utilization":1.0}}}"#
        )
        XCTAssertNil(DevStreamEvent.parse(unknownMsg))

        // resetsAt: 0 and at: 0 must both decode as nil rather than 1970-01-01 (which would look already expired).
        let zeroResetMsg = SSEMessage(
            event: "rate_limit",
            id: nil,
            data: #"{"reading":{"vendor":"claude","account":"Main","status":"allowed","at":0,"fiveHour":{"utilization":0.75,"resetsAt":0}}}"#
        )
        guard case .rateLimit(let reading)? = DevStreamEvent.parse(zeroResetMsg) else {
            return XCTFail("Expected valid rate_limit reading")
        }
        XCTAssertNil(reading.at, "at: 0 must decode as nil, not 1970-01-01")
        XCTAssertNil(reading.fiveHour?.resetsAt)
        XCTAssertEqual(reading.key, "claude:main", "Key must normalize account casing")
        // Unknown vendor with an account name containing "gpt" must NOT be misclassified as Codex.
        XCTAssertNil(UsageProviderFamily.of(vendor: "custom-vendor", providerId: nil, account: "my-gpt-test"))
        XCTAssertEqual(UsageProviderFamily.of(vendor: nil, providerId: nil, account: "codex-pro"), .codex)
    }

    @MainActor
    func testCrossProviderIdenticalAccountIdsCoexistAndServerAlertPropagates() throws {
        let now = baseNow
        let json = """
        {
          "period": "day",
          "byAccount": [
            {
              "account": "main",
              "vendor": "claude",
              "providerId": "anthropic",
              "label": "Claude Main",
              "totalTokens": 120000,
              "fiveHour": { "usedPercent": 65, "resetsAt": "\(iso(now.addingTimeInterval(3600)))", "alert": "approaching" },
              "lastReadingAt": "\(iso(now.addingTimeInterval(-60)))"
            },
            {
              "account": "main",
              "vendor": "codex",
              "providerId": "openai",
              "label": "Codex Main",
              "totalTokens": 80000,
              "fiveHour": { "usedPercent": 40, "resetsAt": "\(iso(now.addingTimeInterval(3600)))", "alert": "none" },
              "lastReadingAt": "\(iso(now.addingTimeInterval(-60)))"
            }
          ]
        }
        """
        let report = UsageReport(try JSONDecoder().decode(JSONValue.self, from: Data(json.utf8)))
        // Live SSE update for Codex "main" at 88% must NOT overwrite Claude "main" and must map 88% to .warn (not .danger).
        let codexLive = DevLiveRateLimitReading(
            vendor: .codex,
            account: "main",
            status: "allowed_warning",
            fiveHour: DevRateLimitWindowReading(utilization: 0.88, resetsAt: now.addingTimeInterval(1800)),
            at: now.addingTimeInterval(-10)
        )
        let snap = UsageChipsSnapshot.build(
            dailyReport: report,
            liveReadings: [codexLive.key: codexLive],
            updatedAt: now,
            now: now
        )
        let claude = try XCTUnwrap(snap.chips.first { $0.family == .claude })
        let codex = try XCTUnwrap(snap.chips.first { $0.family == .codex })
        XCTAssertEqual(claude.accounts.count, 1)
        XCTAssertEqual(codex.accounts.count, 1)
        XCTAssertNotEqual(claude.accounts[0].id, codex.accounts[0].id, "Cross-provider duplicate account ids must be globally unique")
        // Server alert "approaching" at 65% propagates through window, account, and chip levels.
        XCTAssertEqual(claude.tightestWindow?.level, .warn)
        XCTAssertEqual(claude.accounts[0].level, .warn)
        XCTAssertEqual(claude.level, .warn)
        // Live SSE 88% maps to .warn (70–90 threshold), not .danger.
        XCTAssertEqual(codex.percentText, "88%")
        XCTAssertEqual(codex.tightestWindow?.alert, "approaching")
        XCTAssertEqual(codex.level, .warn)

        // Pruning Claude's newer server report must NOT prune Codex's live SSE reading with the same "main" account id.
        let store = DevStore(client: { nil }, cacheURL: nil)
        store.applyLiveRateLimit(codexLive, now: now)
        let claudeNewerJSON = """
        {
          "period": "day",
          "byAccount": [
            {
              "account": "main",
              "vendor": "claude",
              "providerId": "anthropic",
              "label": "Claude Main",
              "lastReadingAt": "\(iso(now))"
            }
          ]
        }
        """
        let claudeNewer = UsageReport(try JSONDecoder().decode(JSONValue.self, from: Data(claudeNewerJSON.utf8)))
        store.pruneLiveRateLimits(against: claudeNewer, now: now)
        XCTAssertEqual(store.liveRateLimits.count, 1, "Claude 'main' report must not prune Codex 'main' live reading")
    }

    @MainActor
    func testResetUsageChipsStateUnblocksNewServerSessionUsageLoadDuringInFlightFetch() async {
        let slowCfg = URLSessionConfiguration.ephemeral
        slowCfg.protocolClasses = [DelayedUsageStubProtocol.self]
        let slowSession = URLSession(configuration: slowCfg)
        var currentClient = APIClient(
            config: ServerConfig(baseURL: URL(string: "http://127.0.0.1:1")!, token: "tok-old", deviceId: "d1", deviceName: "Test"),
            session: slowSession
        )
        let store = DevStore(client: { currentClient }, cacheURL: nil)

        // Start a slow 7d load on tok-old, then immediately switch token & reset before it completes.
        let oldTask = Task { await store.loadSessionUsage() }
        let enteredLoading = await waitUntil { store.loadingUsage }
        XCTAssertTrue(enteredLoading)

        currentClient = APIClient(
            config: ServerConfig(baseURL: URL(string: "http://127.0.0.1:1")!, token: "tok-new", deviceId: "d1", deviceName: "Test"),
            session: slowSession
        )
        store.resetUsageChipsState()
        XCTAssertFalse(store.loadingUsage, "resetUsageChipsState must clear loadingUsage so new server loadSessionUsage is not dropped")

        await store.loadSessionUsage()
        await oldTask.value
        XCTAssertNotNil(store.usageSnapshot, "New server's 7d usageSnapshot must load immediately after token switch")
        XCTAssertEqual(store.usageSnapshot?.totalTokens, 111)
        XCTAssertFalse(store.loadingUsage)
    }

    func testThreeAccountMixedHeadroomStrictWeakOrderingAndDuplicateAccountRowGuard() throws {
        // 3 accounts where A/B have headroom (A: 0.2/20%, B: 1.6/80%) and C has nil headroom (50%):
        // All 6 permutations MUST deterministically pick A (lowest usedPercent 20%) with zero cycle/crash.
        let a = UsageRosterAccount(
            id: "a", family: .claude, vendor: .claude, label: "A", headroom: 0.2,
            fiveHour: UsageChipWindow(kind: .fiveHour, usedPercent: 20)
        )
        let b = UsageRosterAccount(
            id: "b", family: .claude, vendor: .claude, label: "B", headroom: 1.6,
            fiveHour: UsageChipWindow(kind: .fiveHour, usedPercent: 80)
        )
        let c = UsageRosterAccount(
            id: "c", family: .claude, vendor: .claude, label: "C", headroom: nil,
            fiveHour: UsageChipWindow(kind: .fiveHour, usedPercent: 50)
        )
        let perms = [
            [a, b, c], [a, c, b], [b, a, c], [b, c, a], [c, a, b], [c, b, a]
        ]
        for perm in perms {
            XCTAssertEqual(UsageChipsSnapshot.pickRouterPreferredAccountId(in: perm), "a")
        }

        // Duplicate byAccount row with older/nil lastReadingAt must not overwrite a newer timestamped row.
        let dupJSON = """
        {
          "period": "day",
          "byAccount": [
            {
              "account": "claude-main",
              "vendor": "claude",
              "providerId": "anthropic",
              "label": "Claude Main",
              "fiveHour": { "usedPercent": 82, "resetsAt": "\(iso(baseNow.addingTimeInterval(3600)))", "alert": "approaching" },
              "lastReadingAt": "\(iso(baseNow.addingTimeInterval(-30)))"
            },
            {
              "account": "claude-main",
              "vendor": "claude",
              "providerId": "anthropic",
              "label": "Claude Main",
              "fiveHour": { "usedPercent": 15, "resetsAt": "\(iso(baseNow.addingTimeInterval(3600)))", "alert": "none" }
            }
          ]
        }
        """
        let dupReport = UsageReport(try JSONDecoder().decode(JSONValue.self, from: Data(dupJSON.utf8)))
        let snap = UsageChipsSnapshot.build(dailyReport: dupReport, updatedAt: baseNow, now: baseNow)
        let claude = try XCTUnwrap(snap.chips.first { $0.family == .claude })
        XCTAssertEqual(claude.percentText, "82%", "Older/undated duplicate row must not overwrite newer row")
        XCTAssertEqual(claude.accounts[0].label, "Claude Main", "Duplicate row for the same account must not trigger '(account)' suffix")

        // Non-finite and extreme headroom values must never trap Int quantization.
        let extremeA = UsageRosterAccount(
            id: "ex-a", family: .claude, vendor: .claude, label: "A", headroom: 1e20,
            fiveHour: UsageChipWindow(kind: .fiveHour, usedPercent: 60)
        )
        let extremeB = UsageRosterAccount(
            id: "ex-b", family: .claude, vendor: .claude, label: "B", headroom: .infinity,
            fiveHour: UsageChipWindow(kind: .fiveHour, usedPercent: 25)
        )
        XCTAssertEqual(UsageChipsSnapshot.pickRouterPreferredAccountId(in: [extremeA, extremeB]), "ex-b")
    }

    @MainActor
    func testCaseInsensitiveDeepLinkHostCodableRoundTripAndExpiredWindowPrune() throws {
        // Uppercase hosts normalize cleanly inside applyDeepLinkHost (detached & main scenes).
        var detachedState = UsageOverlayRouteState()
        detachedState.applyDeepLinkHost("USAGE", hasActiveLocalRosterPopover: false, hasActiveLocalUsageSheet: false)
        XCTAssertTrue(detachedState.showUsage)
        XCTAssertEqual(detachedState.usageRequestNonce, 1)
        detachedState.showUsage = false
        detachedState.applyDeepLinkHost("USAGE-ROSTER", hasActiveLocalUsageSheet: true)
        XCTAssertEqual(detachedState.pendingOverlay, .usageRoster)
        detachedState.consumePendingOverlayAfterDismiss(dismissed: .usage)
        XCTAssertTrue(detachedState.showUsageRoster)
        detachedState.applyDeepLinkHost("MORE")
        XCTAssertFalse(detachedState.showUsageRoster)

        // Default JSONEncoder -> JSONDecoder round-trip preserves Unix seconds for at & resetsAt.
        let resetDate = baseNow.addingTimeInterval(3600)
        let original = DevLiveRateLimitReading(
            vendor: .claude,
            account: "claude-main",
            status: "allowed",
            fiveHour: DevRateLimitWindowReading(utilization: 0.55, resetsAt: resetDate),
            at: baseNow
        )
        let encoded = try JSONEncoder().encode(original)
        let decoded = try JSONDecoder().decode(DevLiveRateLimitReading.self, from: encoded)
        XCTAssertEqual(decoded.at?.timeIntervalSince1970 ?? 0, baseNow.timeIntervalSince1970, accuracy: 0.5)
        XCTAssertEqual(decoded.fiveHour?.resetsAt?.timeIntervalSince1970 ?? 0, resetDate.timeIntervalSince1970, accuracy: 0.5)

        // pruneLiveRateLimits immediately drops readings whose windows have all passed resetsAt.
        let store = DevStore(client: { nil }, cacheURL: nil)
        let expired = DevLiveRateLimitReading(
            vendor: .codex,
            account: "codex-pro",
            status: "allowed",
            fiveHour: DevRateLimitWindowReading(utilization: 0.9, resetsAt: baseNow.addingTimeInterval(-10)),
            at: baseNow.addingTimeInterval(-60)
        )
        store.applyLiveRateLimit(expired, now: baseNow)
        let emptyReport = UsageReport(try JSONDecoder().decode(JSONValue.self, from: Data(#"{"period":"day","byAccount":[]}"#.utf8)))
        store.pruneLiveRateLimits(against: emptyReport, now: baseNow)
        XCTAssertTrue(store.liveRateLimits.isEmpty, "pruneLiveRateLimits must drop readings whose windows already reset")
    }

    @MainActor
    func testApplyLiveRateLimitFiresDailyUsageRefreshWhenPollObserverActive() async {
        let cfg = URLSessionConfiguration.ephemeral
        cfg.protocolClasses = [DelayedUsageStubProtocol.self]
        let session = URLSession(configuration: cfg)
        let client = APIClient(
            config: ServerConfig(baseURL: URL(string: "http://127.0.0.1:1")!, token: "tok-sse", deviceId: "d1", deviceName: "Test"),
            session: session
        )
        let store = DevStore(client: { client }, cacheURL: nil)
        store.retainUsageChipsPolling(triggerImmediate: false)
        defer { store.releaseUsageChipsPolling() }

        let reading = DevLiveRateLimitReading(
            vendor: .claude,
            account: "claude-main",
            status: "allowed_warning",
            fiveHour: DevRateLimitWindowReading(utilization: 0.85, resetsAt: Date.now.addingTimeInterval(3600)),
            at: Date.now
        )
        store.applyLiveRateLimit(reading, now: Date.now)
        // Wait deterministically for the debounced `views/usage?period=day` request (DelayedUsageStubProtocol responds in 150ms).
        let loaded = await waitUntil { store.dailyUsageSnapshot != nil }
        XCTAssertTrue(loaded, "applyLiveRateLimit must not self-throttle its debounced loadUsageChips(force: false) call")
        XCTAssertEqual(store.dailyUsageSnapshot?.totalTokens, 111)

        // Verify 7d fallback tooltip explains no quota tracking and uses "기간" prefix rather than hardcoded "오늘".
        let chip = ProviderUsageChip(
            family: .deepseek,
            accounts: [],
            tightestWindow: nil,
            isBlocked: false,
            hasAnyBlockedAccount: false,
            preferredAccountId: nil,
            todayTokens: 240_000,
            todayCostKrw: 1200,
            todayEstKrw: 1200,
            isLiveReading: false,
            lastReadingAt: nil
        )
        let tip = chip.tooltipText(now: baseNow, freshness: .live, periodIsDaily: false)
        XCTAssertTrue(tip.contains("한도 추적 없음 · 기간 사용량만"))
        XCTAssertTrue(tip.contains("240k tok"))
    }

    @MainActor
    func testBlockedWidthEstimateClockSkewTrimmedAccountTodayTokensAndCompactModalHelper() throws {
        // 1) Korean "차단" blocked chip reserves wider glyph budget than short ASCII percent so narrow bars never clip.
        let blockedChip = ProviderUsageChip(
            family: .claude,
            accounts: [],
            tightestWindow: nil,
            isBlocked: true,
            hasAnyBlockedAccount: true,
            preferredAccountId: nil,
            todayTokens: 0,
            todayCostKrw: 0,
            todayEstKrw: 0,
            isLiveReading: false,
            lastReadingAt: nil
        )
        let normalChip = ProviderUsageChip(
            family: .claude,
            accounts: [],
            tightestWindow: UsageChipWindow(kind: .fiveHour, usedPercent: 5),
            isBlocked: false,
            hasAnyBlockedAccount: false,
            preferredAccountId: nil,
            todayTokens: 0,
            todayCostKrw: 0,
            todayEstKrw: 0,
            isLiveReading: false,
            lastReadingAt: nil
        )
        let blockedSpec = UsageChipsLayout.estimatedWidthSpec(for: blockedChip)
        let normalSpec = UsageChipsLayout.estimatedWidthSpec(for: normalChip)
        XCTAssertGreaterThan(blockedSpec.compactWidth, normalSpec.compactWidth)
        XCTAssertGreaterThanOrEqual(blockedSpec.compactWidth, 53)

        // 2) Whitespace-only raw SSE account normalizes to family.displayName (never blank label).
        let whitespaceReading = DevLiveRateLimitReading(
            vendor: .codex,
            account: "   ",
            status: "allowed",
            fiveHour: DevRateLimitWindowReading(utilization: 0.42, resetsAt: baseNow.addingTimeInterval(3600)),
            at: baseNow
        )
        let wsSnap = UsageChipsSnapshot.build(
            dailyReport: nil,
            fallbackReport: nil,
            liveReadings: [whitespaceReading.key: whitespaceReading],
            updatedAt: baseNow,
            now: baseNow
        )
        let codex = try XCTUnwrap(wsSnap.chips.first { $0.family == .codex })
        XCTAssertEqual(codex.accounts.first?.label, UsageProviderFamily.codex.displayName)

        // 3) Slightly fast server clock (`at` in future) is clamped to `now` at storage time so subsequent normal readings are not dropped.
        let store = DevStore(client: { nil }, cacheURL: nil)
        let futureReading = DevLiveRateLimitReading(
            vendor: .claude,
            account: "claude-main",
            status: "allowed",
            fiveHour: DevRateLimitWindowReading(utilization: 0.50, resetsAt: baseNow.addingTimeInterval(3600)),
            at: baseNow.addingTimeInterval(180)
        )
        store.applyLiveRateLimit(futureReading, now: baseNow)
        XCTAssertEqual(store.liveRateLimits[futureReading.key]?.at, baseNow)

        let normalFollowUp = DevLiveRateLimitReading(
            vendor: .claude,
            account: "claude-main",
            status: "allowed",
            fiveHour: DevRateLimitWindowReading(utilization: 0.65, resetsAt: baseNow.addingTimeInterval(3600)),
            at: baseNow.addingTimeInterval(10)
        )
        store.applyLiveRateLimit(normalFollowUp, now: baseNow.addingTimeInterval(10))
        XCTAssertEqual(store.liveRateLimits[futureReading.key]?.fiveHour?.utilization ?? 0, 0.65, accuracy: 0.001)

        // 4) DevStore.todayTokens strictly prefers daily snapshot or 7d todayWindow and never returns a 7d cumulative total.
        let weekOnlyJSON = #"{"period":"7d","totals":{"totalTokens":900000,"estKrw":9000},"byAccount":[]}"#
        store.usageSnapshot = UsageReport(try JSONDecoder().decode(JSONValue.self, from: Data(weekOnlyJSON.utf8)))
        XCTAssertEqual(store.todayTokens, 0, "7d cumulative total without todayWindow must not be reported as todayTokens")
        let dailyJSON = #"{"period":"day","totals":{"totalTokens":42000,"estKrw":420},"byAccount":[]}"#
        store.dailyUsageSnapshot = UsageReport(try JSONDecoder().decode(JSONValue.self, from: Data(dailyJSON.utf8)))
        XCTAssertEqual(store.todayTokens, 42000)

        // 5) DesktopLayoutMetrics.isCompactModalSection aligns with TabRoot modal sheets.
        XCTAssertTrue(DesktopLayoutMetrics.isCompactModalSection("approvals"))
        XCTAssertTrue(DesktopLayoutMetrics.isCompactModalSection("mail"))
        XCTAssertTrue(DesktopLayoutMetrics.isCompactModalSection("terminal"))
        XCTAssertFalse(DesktopLayoutMetrics.isCompactModalSection("dev"))
        XCTAssertFalse(DesktopLayoutMetrics.isCompactModalSection("more"))
        XCTAssertFalse(DesktopLayoutMetrics.isCompactModalSection("todos"))
    }

    func testAgyLiveAndEstimatedQuotaWindowsLabelsLastReadingAndPerPeriodCache() throws {
        let now = Date(timeIntervalSince1970: 1_796_951_760) // 2026-12-11T01:16:00Z
        let threeMinAgo = "2026-12-11T01:13:00.000Z"
        let reset5h = "2026-12-11T03:15:38.000Z"
        let reset7d = "2026-12-13T00:00:09.000Z"

        // 1) Live agy quota (estimated absent / false)
        let liveJson = """
        {
          "period":"day",
          "byAccount":[
            {
              "account":"agy-cli","vendor":"agy","providerId":"antigravity","label":"Antigravity CLI",
              "status":"allowed","headroom":1.2,"calls":120,"totalTokens":160000000,"estKrw":98000,
              "fiveHour":{"utilization":0.2638,"usedPercent":26,"resetsAt":"\(reset5h)","alert":"none"},
              "sevenDay":{"utilization":0.6522,"usedPercent":65,"resetsAt":"\(reset7d)","alert":"none"},
              "mostConstrained":{"window":"seven_day","utilization":0.6522,"usedPercent":65,"resetsAt":"\(reset7d)","alert":"none"},
              "lastReadingAt":"\(threeMinAgo)"
            }
          ]
        }
        """
        let liveReport = UsageReport(try JSONDecoder().decode(JSONValue.self, from: Data(liveJson.utf8)))
        let liveSnap = UsageChipsSnapshot.build(dailyReport: liveReport, updatedAt: now, now: now)
        let liveChip = try XCTUnwrap(liveSnap.chips.first { $0.family == .agy })
        XCTAssertFalse(liveChip.isEstimated)
        XCTAssertEqual(liveChip.percentText, "65%")
        XCTAssertEqual(liveChip.accounts.first?.todayTokens, 160_000_000)
        XCTAssertEqual(liveChip.accounts.first?.todayCalls, 120)
        XCTAssertEqual(liveChip.accounts.first?.lastReadingLabel(now: now), "3분 전 기준")
        XCTAssertTrue(liveChip.tooltipText(now: now, freshness: .live).contains("3분 전 기준"))
        XCTAssertFalse(liveChip.tooltipText(now: now, freshness: .live).contains("추정"))

        // 2) Estimated agy fallback (estimated: true)
        let estJson = """
        {
          "period":"day",
          "byAccount":[
            {
              "account":"agy-cli","vendor":"agy","providerId":"antigravity","label":"Antigravity CLI",
              "status":null,"headroom":null,"calls":48,"totalTokens":24000000,"estKrw":30000,
              "fiveHour":{"utilization":0.42,"usedPercent":42,"resetsAt":"\(reset5h)","alert":"none","estimated":true},
              "sevenDay":{"utilization":0.18,"usedPercent":18,"resetsAt":"\(reset7d)","alert":"none","estimated":true},
              "mostConstrained":{"window":"five_hour","utilization":0.42,"usedPercent":42,"resetsAt":"\(reset5h)","alert":"none","estimated":true},
              "lastReadingAt":"\(threeMinAgo)"
            }
          ]
        }
        """
        let estReport = UsageReport(try JSONDecoder().decode(JSONValue.self, from: Data(estJson.utf8)))
        // UsageReport equality distinguishes account quota changes even when period/totals match
        XCTAssertNotEqual(liveReport, estReport)
        let estSnap = UsageChipsSnapshot.build(dailyReport: estReport, updatedAt: now, now: now)
        let estChip = try XCTUnwrap(estSnap.chips.first { $0.family == .agy })
        XCTAssertTrue(estChip.isEstimated)
        XCTAssertEqual(estChip.percentText, "~42%")
        XCTAssertTrue(estChip.tooltipText(now: now, freshness: .live).contains("(추정)"))
        XCTAssertEqual(estChip.accounts.first?.fiveHour?.estimated, true)
        XCTAssertEqual(estChip.accounts.first?.sevenDay?.estimated, true)
        // Detailed layout width reserves room for the "추정" badge compared to non-estimated chip
        let liveWidth = UsageChipsLayout.estimatedWidthSpec(for: liveChip).detailedWidth
        let estWidth = UsageChipsLayout.estimatedWidthSpec(for: estChip).detailedWidth
        XCTAssertGreaterThan(estWidth, liveWidth)

        // 3) Live SSE window decodes optional `estimated` flag cleanly
        let sseData = Data(#"{"vendor":"agy","account":"agy-cli","status":"allowed","fiveHour":{"utilization":0.33,"estimated":true},"at":"2026-12-11T01:15:00.000Z"}"#.utf8)
        let sseReading = try JSONDecoder().decode(DevLiveRateLimitReading.self, from: sseData)
        XCTAssertEqual(sseReading.fiveHour?.estimated, true)
        let sseSnap = UsageChipsSnapshot.build(dailyReport: nil, liveReadings: [sseReading.key: sseReading], updatedAt: now, now: now)
        let sseChip = try XCTUnwrap(sseSnap.chips.first { $0.family == .agy })
        XCTAssertTrue(sseChip.isEstimated)
        XCTAssertEqual(sseChip.percentText, "~33%")
    }

    @MainActor
    func testDevStorePerPeriodUsageCacheAndPurposeLabelCache() async throws {
        let store = DevStore { nil }
        let dayReport = UsageReport(try JSONDecoder().decode(JSONValue.self, from: Data(#"{"period":"day","totals":{"calls":5,"totalTokens":1000}}"#.utf8)))
        let weekReport = UsageReport(try JSONDecoder().decode(JSONValue.self, from: Data(#"{"period":"7d","totals":{"calls":40,"totalTokens":40000},"bySession":[{"sessionId":"mac-node/s1","turns":9,"totalTokens":12000,"estKrw":1500}]}"#.utf8)))
        let monthReport = UsageReport(try JSONDecoder().decode(JSONValue.self, from: Data(#"{"period":"month","totals":{"calls":90,"totalTokens":90000}}"#.utf8)))

        // Fallback to usageSnapshot when per-period 7d entry hasn't been populated directly yet
        store.usageSnapshot = weekReport
        XCTAssertEqual(store.cachedUsageReport(for: "7d")?.totalTokens, 40000)

        // cacheUsageReport(for: "7d") updates usageSnapshot AND sessionUsage together
        let weekNew = UsageReport(try JSONDecoder().decode(JSONValue.self, from: Data(#"{"period":"7d","totals":{"calls":55,"totalTokens":55000},"bySession":[{"sessionId":"mac-node/s1","turns":14,"totalTokens":22000,"estKrw":2800}]}"#.utf8)))
        store.cacheUsageReport(dayReport, for: "day")
        store.cacheUsageReport(weekNew, for: "7d")
        store.cacheUsageReport(monthReport, for: "month")
        store.cachePurposeLabels(["classify": "분류"])

        XCTAssertEqual(store.cachedUsageReport(for: "day")?.totalTokens, 1000)
        XCTAssertEqual(store.cachedUsageReport(for: "7d")?.totalTokens, 55000)
        XCTAssertEqual(store.usageSnapshot?.totalTokens, 55000)
        XCTAssertEqual(store.sessionUsage["mac-node/s1"]?.turns, 14)
        XCTAssertEqual(store.cachedUsageReport(for: "month")?.totalTokens, 90000)
        XCTAssertEqual(store.dailyUsageSnapshot?.totalTokens, 1000)
        XCTAssertEqual(store.cachedPurposeLabels["classify"], "분류")
        XCTAssertEqual(UsageRosterAccount.formatLastReading(Date(timeIntervalSince1970: 1_000_000), now: Date(timeIntervalSince1970: 1_000_180)), "3분 전 기준")

        // Reset clears per-period reports and purpose label cache too
        store.resetUsageChipsState()
        XCTAssertNil(store.cachedUsageReport(for: "day"))
        XCTAssertNil(store.cachedUsageReport(for: "month"))
        XCTAssertTrue(store.cachedPurposeLabels.isEmpty)

        // Verify loadUsageChips(force: false) omits fresh=1, loadUsageChips(force: true) passes fresh=1,
        // and loadSessionUsage() refreshes cachedUsageReport(for: "7d") too.
        UsageQueryRecorderProtocol.recordedURLs = []
        UsageQueryRecorderProtocol.responseData = Data(#"{"ok":true,"data":{"period":"7d","totals":{"calls":77,"totalTokens":77000},"bySession":[]}}"#.utf8)
        let cfg = URLSessionConfiguration.ephemeral
        cfg.protocolClasses = [UsageQueryRecorderProtocol.self]
        let client = APIClient(
            config: ServerConfig(baseURL: URL(string: "http://127.0.0.1:1")!, token: "tok", deviceId: "d", deviceName: "dev"),
            session: URLSession(configuration: cfg)
        )
        let netStore = DevStore(client: { client })
        netStore.cacheUsageReport(weekReport, for: "7d")
        await netStore.loadSessionUsage()
        XCTAssertEqual(netStore.cachedUsageReport(for: "7d")?.totalTokens, 77000)

        await netStore.loadUsageChips(force: false)
        await netStore.loadUsageChips(force: true)
        let usageQueries = UsageQueryRecorderProtocol.recordedURLs.compactMap { $0.query }
        XCTAssertTrue(usageQueries.contains { $0.contains("period=day") && !$0.contains("fresh=1") })
        XCTAssertTrue(usageQueries.contains { $0.contains("period=day") && $0.contains("fresh=1") })
    }

    @MainActor
    private func waitUntil(timeout: Duration = .seconds(2), _ predicate: () -> Bool) async -> Bool {
        let clock = ContinuousClock()
        let deadline = clock.now.advanced(by: timeout)
        while clock.now < deadline {
            if predicate() { return true }
            try? await Task.sleep(for: .milliseconds(10))
        }
        return predicate()
    }
}

private final class DelayedUsageStubProtocol: URLProtocol, @unchecked Sendable {
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        let url = request.url ?? URL(string: "http://127.0.0.1:1")!
        let payload = Data(#"{"ok":true,"view":"usage","version":1,"data":{"period":"day","totals":{"totalTokens":111,"estKrw":1},"byAccount":[]}}"#.utf8)
        DispatchQueue.global().asyncAfter(deadline: .now() + 0.15) {
            let resp = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
            self.client?.urlProtocol(self, didReceive: resp, cacheStoragePolicy: .notAllowed)
            self.client?.urlProtocol(self, didLoad: payload)
            self.client?.urlProtocolDidFinishLoading(self)
        }
    }
    override func stopLoading() {}
}

private final class CancelledStubProtocol: URLProtocol, @unchecked Sendable {
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        client?.urlProtocol(self, didFailWithError: URLError(.cancelled))
    }
    override func stopLoading() {}
}

private final class UsageQueryRecorderProtocol: URLProtocol, @unchecked Sendable {
    nonisolated(unsafe) static var recordedURLs: [URL] = []
    nonisolated(unsafe) static var responseData = Data()
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        let url = request.url ?? URL(string: "http://127.0.0.1:1")!
        Self.recordedURLs.append(url)
        let resp = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
        client?.urlProtocol(self, didReceive: resp, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Self.responseData)
        client?.urlProtocolDidFinishLoading(self)
    }
    override func stopLoading() {}
}
