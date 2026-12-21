import Foundation

/// Provider / model families surfaced as compact chips in the sidebar, status bar, Dev header, and Usage screen.
public enum UsageProviderFamily: String, CaseIterable, Codable, Sendable, Hashable, Identifiable {
    case claude, codex, agy, deepseek, kimi, opencode

    public var id: String { rawValue }
    public var displayName: String { self == .agy ? "agy/Gemini" : shortLabel }
    public var shortLabel: String {
        switch self {
        case .claude: "Claude"
        case .codex: "Codex"
        case .agy: "agy"
        case .deepseek: "DeepSeek"
        case .kimi: "Kimi"
        case .opencode: "OpenCode"
        }
    }
    public var letterBadge: String {
        switch self {
        case .claude: "C"
        case .codex: "X"
        case .agy: "A"
        case .deepseek: "D"
        case .kimi: "K"
        case .opencode: "O"
        }
    }
    public var vendor: Vendor {
        switch self {
        case .claude: .claude
        case .codex: .codex
        case .agy: .agy
        case .deepseek: .deepseek
        case .kimi: .kimi
        case .opencode: .opencode
        }
    }
    public var sortOrder: Int { Self.allCases.firstIndex(of: self) ?? 0 }

    private static let authExactAndPrefix: [(UsageProviderFamily, exact: [String], prefixes: [String])] = [
        (.opencode, ["opencode", "opencode-go"], ["opencode-", "opencode:", "opencode/"]),
        (.claude, ["claude", "anthropic"], ["claude-", "claude:", "claude/", "anthropic:", "anthropic/"]),
        (.codex, ["codex", "openai"], ["codex-", "codex:", "codex/", "openai"]),
        (.agy, ["agy", "antigravity", "gemini", "google"], ["agy-", "agy:", "agy/", "gemini-", "gemini:", "gemini/"]),
        (.deepseek, ["deepseek"], ["deepseek"]),
        (.kimi, ["kimi", "moonshot"], ["kimi", "moonshot"]),
    ]
    private static let authContains: [(UsageProviderFamily, [String])] = [
        (.opencode, ["opencode"]), (.claude, ["anthropic"]), (.codex, ["gpt"]),
        (.agy, ["antigravity", "gemini"]), (.deepseek, ["deepseek"]), (.kimi, ["moonshot"]),
    ]
    private static let accountRules: [(UsageProviderFamily, exact: [String], prefixes: [String])] = [
        (.claude, ["claude"], ["claude-", "claude:", "anthropic-"]),
        (.codex, ["codex"], ["codex-", "codex:", "openai-"]),
        (.agy, ["agy", "antigravity", "gemini"], ["agy-", "agy:", "antigravity-", "gemini-"]),
        (.deepseek, ["deepseek"], ["deepseek-", "deepseek:"]),
        (.kimi, ["kimi", "moonshot"], ["kimi-", "moonshot-"]),
        (.opencode, ["opencode"], ["opencode-", "opencode:"]),
    ]

    public static func of(vendor: String? = nil, providerId: String? = nil, account: String? = nil) -> UsageProviderFamily? {
        func match(_ raw: String, rules: [(UsageProviderFamily, exact: [String], prefixes: [String])]) -> UsageProviderFamily? {
            for (fam, exact, prefixes) in rules {
                if exact.contains(raw) || prefixes.contains(where: raw.hasPrefix) { return fam }
            }
            return nil
        }
        let cleanVendor = vendor?.trimmed.lowercased() ?? ""
        let cleanProvider = providerId?.trimmed.lowercased() ?? ""
        for raw in [cleanVendor, cleanProvider] where !raw.isEmpty {
            if let fam = match(raw, rules: authExactAndPrefix) { return fam }
            for (fam, needles) in authContains where needles.contains(where: raw.contains) { return fam }
        }
        guard cleanVendor.isEmpty && cleanProvider.isEmpty, let cleanAcct = account?.nonEmptyTrimmed?.lowercased() else { return nil }
        return match(cleanAcct, rules: accountRules)
    }
}

public enum UsageChipLevel: String, Sendable, Hashable, Comparable {
    case normal, warn, danger
    public static let warnThreshold: Double = 70
    public static let dangerThreshold: Double = 90
    private var rank: Int { self == .normal ? 0 : self == .warn ? 1 : 2 }
    public static func < (lhs: UsageChipLevel, rhs: UsageChipLevel) -> Bool { lhs.rank < rhs.rank }
    public var isUrgent: Bool { self != .normal }

    public static func from(usedPercent: Double?, isBlocked: Bool, alert: String? = nil) -> UsageChipLevel {
        if isBlocked { return .danger }
        let alertLevel: UsageChipLevel = switch alert?.trimmed.lowercased() {
        case "blocked", "over": .danger
        case "approaching": .warn
        default: .normal
        }
        let pctLevel: UsageChipLevel = usedPercent.flatMap { $0.isFinite ? UsageShared.clampPct($0) : nil }.map {
            $0 > dangerThreshold ? .danger : $0 >= warnThreshold ? .warn : .normal
        } ?? .normal
        return max(alertLevel, pctLevel)
    }
}

public enum UsageChipWindowKind: String, Sendable, Hashable {
    case fiveHour = "five_hour", sevenDay = "seven_day"
    public var shortLabel: String { self == .fiveHour ? "5h" : "7d" }
    public var koreanLabel: String { self == .fiveHour ? "5시간" : "주간" }
}

public struct UsageChipWindow: Sendable, Hashable {
    public var kind: UsageChipWindowKind; public var usedPercent: Double; public var resetsAt: Date?
    public var ratePerHourPct: Double?; public var etaThreshold: Date?; public var etaFull: Date?
    public var alert: String; public var estimated: Bool
    public var label: String?; public var durationMins: Int?; public var serverKind: String?

    public init(kind: UsageChipWindowKind, usedPercent: Double, resetsAt: Date? = nil, ratePerHourPct: Double? = nil,
                etaThreshold: Date? = nil, etaFull: Date? = nil, alert: String = "none", estimated: Bool = false,
                label: String? = nil, durationMins: Int? = nil, serverKind: String? = nil) {
        self.kind = kind; self.usedPercent = UsageShared.clampPct(usedPercent); self.resetsAt = resetsAt
        self.ratePerHourPct = ratePerHourPct; self.etaThreshold = etaThreshold; self.etaFull = etaFull
        self.alert = alert; self.estimated = estimated; self.label = label; self.durationMins = durationMins; self.serverKind = serverKind
    }

    public var roundedPercent: Int { Int(usedPercent.rounded()) }
    public var remainingPercent: Int { max(0, 100 - roundedPercent) }
    public var isBlocked: Bool { alert == "blocked" }
    public var displayLabel: String { UsageShared.windowLabel(label: label, durationMins: durationMins, kindOrWindow: nil, fallback: kind.koreanLabel) }
    public var shortTag: String { serverKind ?? kind.shortLabel }
    public var level: UsageChipLevel { UsageChipLevel.from(usedPercent: usedPercent, isBlocked: isBlocked, alert: alert) }
    public func limitLine(now: Date = .now, calendar: Calendar = .current) -> String {
        UsageChipsFormat.limitLine(label: displayLabel, usedPercent: usedPercent, resetsAt: resetsAt, estimated: estimated, now: now, calendar: calendar)
    }
    func inheritingMetadata(from other: UsageChipWindow?) -> UsageChipWindow {
        guard let other else { return self }
        var c = self
        c.label = c.label ?? other.label; c.durationMins = c.durationMins ?? other.durationMins; c.serverKind = c.serverKind ?? other.serverKind
        return c
    }
    public func resetCountdown(now: Date = .now) -> String? { UsageChipsFormat.resetCountdown(to: resetsAt, now: now) }
    public func resetSentence(now: Date = .now) -> String? { UsageChipsFormat.resetSentence(to: resetsAt, now: now) }

    public func isTighter(than other: UsageChipWindow, now: Date = .now) -> Bool {
        if isBlocked != other.isBlocked { return isBlocked }
        if abs(usedPercent - other.usedPercent) > 0.001 { return usedPercent > other.usedPercent }
        let sp = resetsAt.flatMap { $0 > now ? $0 : nil }, op = other.resetsAt.flatMap { $0 > now ? $0 : nil }
        if let sp, let op, sp != op { return sp < op }
        if (sp != nil) != (op != nil) { return sp != nil }
        return kind == .fiveHour && other.kind == .sevenDay
    }

    public static func tightest(fiveHour: UsageChipWindow?, sevenDay: UsageChipWindow?, now: Date = .now) -> UsageChipWindow? {
        switch (fiveHour, sevenDay) {
        case (nil, nil): nil
        case (let f?, nil): f
        case (nil, let s?): s
        case (let f?, let s?): s.isTighter(than: f, now: now) ? s : f
        }
    }
}

public struct UsageRosterAccount: Sendable, Hashable, Identifiable {
    public var id: String; public var family: UsageProviderFamily; public var vendor: Vendor?; public var label: String
    public var status: String?; public var blocked: String?; public var headroom: Double?
    public var fiveHour: UsageChipWindow?; public var sevenDay: UsageChipWindow?; public var tightestWindow: UsageChipWindow?
    public var todayTokens: Double; public var todayCostKrw: Double; public var todayEstKrw: Double; public var todayCalls: Double
    public var isPreferredByRouter: Bool; public var isLiveReading: Bool; public var lastReadingAt: Date?
    public var planLabel: String? = nil; public var blockReason: String? = nil; public var blockResetsAt: Date? = nil
    public var balance: UsageAccountBalance? = nil; public var extraWindows: [UsageChipWindow] = []

    public init(id: String, family: UsageProviderFamily, vendor: Vendor?, label: String, status: String? = nil, blocked: String? = nil,
                headroom: Double? = nil, fiveHour: UsageChipWindow? = nil, sevenDay: UsageChipWindow? = nil, tightestWindow: UsageChipWindow? = nil,
                todayTokens: Double = 0, todayCostKrw: Double = 0, todayEstKrw: Double = 0, todayCalls: Double = 0,
                isPreferredByRouter: Bool = false, isLiveReading: Bool = false, lastReadingAt: Date? = nil) {
        self.id = id; self.family = family; self.vendor = vendor; self.label = label; self.status = status
        self.blocked = blocked; self.headroom = headroom; self.fiveHour = fiveHour; self.sevenDay = sevenDay
        self.tightestWindow = tightestWindow ?? UsageChipWindow.tightest(fiveHour: fiveHour, sevenDay: sevenDay)
        self.todayTokens = todayTokens; self.todayCostKrw = todayCostKrw; self.todayEstKrw = todayEstKrw; self.todayCalls = todayCalls
        self.isPreferredByRouter = isPreferredByRouter; self.isLiveReading = isLiveReading; self.lastReadingAt = lastReadingAt
    }

    public var isBlocked: Bool {
        (blocked?.isEmpty == false) || UsageShared.isBlockedStatus(status)
            || fiveHour?.isBlocked == true || sevenDay?.isBlocked == true || extraWindows.contains(where: \.isBlocked)
    }
    public var hasQuotaWindow: Bool { fiveHour != nil || sevenDay != nil || !extraWindows.isEmpty }
    public var isEstimated: Bool { tightestWindow?.estimated == true }
    public var allWindows: [UsageChipWindow] { [fiveHour, sevenDay].compactMap { $0 } + extraWindows }
    public var planDisplay: String { UsageBlockInfo.planDisplay(planLabel) }
    public var isPlanUnknown: Bool { UsageBlockInfo.isUnknownPlan(planLabel) }
    public var balanceLabel: String? { balance?.remainingLabel }
    public var level: UsageChipLevel { UsageChipLevel.from(usedPercent: tightestWindow?.usedPercent, isBlocked: isBlocked, alert: tightestWindow?.alert) }
    public var todaySpendLabel: String { todayCostKrw > 0 ? UsageFormat.krw(todayCostKrw) : "환산 \(UsageFormat.krw(todayEstKrw))" }

    public func limitLines(now: Date = .now, calendar: Calendar = .current) -> [String] { allWindows.map { $0.limitLine(now: now, calendar: calendar) } }

    public func blockReasonLine(now: Date = .now, calendar: Calendar = .current) -> String? {
        guard isBlocked else { return nil }
        if let reason = blockReason?.nonEmptyTrimmed {
            let reset = blockResetsAt ?? allWindows.first(where: { $0.isBlocked || $0.roundedPercent >= 100 })?.resetsAt
            return UsageChipsFormat.appendReset(reason, resetsAt: reset, now: now, calendar: calendar)
        }
        if let w = allWindows.filter({ $0.isBlocked || $0.roundedPercent >= 100 }).max(by: { $0.usedPercent < $1.usedPercent }) {
            return w.limitLine(now: now, calendar: calendar)
        }
        return UsageBlockInfo.legacyReason(blocked)
    }

    public var blockReasonShort: String? {
        guard isBlocked else { return nil }
        if let reason = blockReason?.nonEmptyTrimmed { return reason }
        if let w = allWindows.filter({ $0.isBlocked || $0.roundedPercent >= 100 }).max(by: { $0.usedPercent < $1.usedPercent }) {
            return "\(w.displayLabel) 한도 100% 소진"
        }
        return UsageBlockInfo.legacyReason(blocked)
    }

    public func lastReadingLabel(now: Date = .now) -> String? { Self.formatLastReading(lastReadingAt, now: now) }
    public static func formatLastReading(_ date: Date?, now: Date = .now) -> String? {
        date.map { "\(UsageChipsFormat.ageMinutesLabel(max(0, Int(now.timeIntervalSince($0) / 60)))) 기준" }
    }
}

public enum UsageFreshness: Sendable, Hashable {
    case live, stale(minutes: Int), offline(minutes: Int?), loadFailed, neverLoaded
    public static let staleThresholdSeconds: TimeInterval = 120
    public var isStaleOrOffline: Bool { self != .live }
    public var isOffline: Bool { if case .offline = self { return true }; return false }
    public var isLoadFailed: Bool { self == .loadFailed }

    public var shortLabel: String {
        switch self {
        case .live: "방금 갱신"
        case .stale(let mins): UsageChipsFormat.ageMinutesLabel(max(1, mins))
        case .offline(let mins): mins.flatMap { $0 > 0 ? "오프라인 · \(UsageChipsFormat.ageMinutesLabel($0))" : nil } ?? "오프라인"
        case .loadFailed: "불러오기 실패"
        case .neverLoaded: "불러오는 중"
        }
    }

    public static func compute(updatedAt: Date?, isOnline: Bool, hasRefreshError: Bool, now: Date = .now) -> UsageFreshness {
        if !isOnline { return .offline(minutes: updatedAt.map { max(0, Int(now.timeIntervalSince($0) / 60)) }) }
        guard let updatedAt else { return hasRefreshError ? .loadFailed : .neverLoaded }
        let age = max(0, now.timeIntervalSince(updatedAt))
        return (hasRefreshError || age >= staleThresholdSeconds) ? .stale(minutes: max(1, Int(age / 60))) : .live
    }
}

public struct ProviderUsageChip: Sendable, Hashable, Identifiable {
    public var family: UsageProviderFamily; public var accounts: [UsageRosterAccount]; public var tightestWindow: UsageChipWindow?
    public var isBlocked: Bool; public var hasAnyBlockedAccount: Bool
    public var hasHotSeat: Bool = false; public var hotSeatLevel: UsageChipLevel? = nil; public var hotSeatSummary: String? = nil
    public var preferredAccountId: String?; public var todayTokens: Double; public var todayCostKrw: Double; public var todayEstKrw: Double
    public var isLiveReading: Bool; public var lastReadingAt: Date?

    public var id: String { family.rawValue }
    public var level: UsageChipLevel { UsageChipLevel.from(usedPercent: tightestWindow?.usedPercent, isBlocked: isBlocked, alert: tightestWindow?.alert) }
    public var isEstimated: Bool { tightestWindow?.estimated == true }
    public var percentText: String {
        if isBlocked { return "차단" }
        if let w = tightestWindow { return w.estimated ? "~\(w.roundedPercent)%" : "\(w.roundedPercent)%" }
        return todayTokens > 0 ? UsageFormat.compactTokens(todayTokens) : "0 tok"
    }
    public var shortWindowTag: String? { tightestWindow?.shortTag }
    public var hasQuotaWindow: Bool { tightestWindow != nil || isBlocked }
    public func resetCountdown(now: Date = .now) -> String? { tightestWindow?.resetCountdown(now: now) }

    public func tooltipText(now: Date = .now, freshness: UsageFreshness, periodIsDaily: Bool = true) -> String {
        var parts = [family.displayName]
        if isBlocked {
            parts.append(accounts.compactMap { $0.blockReasonLine(now: now) }.first ?? "한도 도달")
        } else if let w = tightestWindow {
            parts.append("\(w.limitLine(now: now))\(w.estimated ? " (추정)" : "")")
            if let lr = lastReadingAt { parts.append("\(UsageChipsFormat.ageMinutesLabel(max(0, Int(now.timeIntervalSince(lr) / 60)))) 기준") }
        } else {
            parts.append("한도 추적 없음 · \(periodIsDaily ? "오늘" : "기간") 사용량만")
            if todayTokens > 0 {
                parts.append("\(UsageFormat.compactTokens(todayTokens)) tok")
                parts.append(todayCostKrw > 0 ? UsageFormat.krw(todayCostKrw) : "환산 \(UsageFormat.krw(todayEstKrw))")
            }
        }
        if let prefId = preferredAccountId, let pref = accounts.first(where: { $0.id == prefId }), accounts.count > 1 { parts.append("우선: \(pref.label)") }
        var line = parts.joined(separator: " · ")
        if hasHotSeat, let hotSummary = hotSeatSummary { line += "\n다른 계정 주의: \(hotSummary)" }
        if freshness.isStaleOrOffline && freshness != .neverLoaded { line += "\n\(freshness.shortLabel)" }
        return line
    }
}

public struct UsageChipsSnapshot: Sendable, Hashable {
    public static let liveReadingMaxAgeSeconds: TimeInterval = 600
    public var chips: [ProviderUsageChip]; public var todayTokens: Double; public var todayEstKrw: Double
    public var anomalyCount: Int; public var backpressureLevel: String?; public var updatedAt: Date?
    public var freshness: UsageFreshness; public var periodIsDaily: Bool

    public var hasWarning: Bool {
        chips.contains { $0.level == .warn || $0.level == .danger } || anomalyCount > 0 || backpressureLevel == "tight" || backpressureLevel == "critical"
    }
    public var hasDanger: Bool { chips.contains { $0.level == .danger } || backpressureLevel == "critical" }

    public static func build(dailyReport: UsageReport?, fallbackReport: UsageReport? = nil, liveReadings: [String: DevLiveRateLimitReading] = [:],
                             updatedAt: Date? = nil, isOnline: Bool = true, hasRefreshError: Bool = false, now: Date = .now) -> UsageChipsSnapshot {
        let report = dailyReport ?? fallbackReport
        let periodIsDaily = dailyReport != nil || report?.period == "day"
        var accountMap: [String: UsageRosterAccount] = [:]

        let burnComposite = Dictionary((report?.burnRate?.accounts ?? []).compactMap { a -> (String, Double)? in
            guard let rate = a.ratePerHourPct else { return nil }
            let fam = UsageProviderFamily.of(vendor: a.vendor, account: a.account)?.rawValue ?? ""
            return ("\(fam):\(a.account.lowercased()):\(a.window)", rate)
        }, uniquingKeysWith: { a, _ in a })
        let burnBare = Dictionary((report?.burnRate?.accounts ?? []).compactMap { a -> (String, Double)? in
            guard UsageProviderFamily.of(vendor: a.vendor, account: a.account) == nil, let rate = a.ratePerHourPct else { return nil }
            return ("\(a.account.lowercased()):\(a.window)", rate)
        }, uniquingKeysWith: { a, _ in a })

        func normWin(_ w: UsageAccountWindow, kind: UsageChipWindowKind, family: UsageProviderFamily, acctLower: String) -> UsageChipWindow {
            if let r = w.resetsAt, r <= now {
                return UsageChipWindow(kind: kind, usedPercent: 0, label: w.label, durationMins: w.windowDurationMins, serverKind: w.kind)
            }
            let wk = kind.rawValue
            let rate = burnComposite["\(family.rawValue):\(acctLower):\(wk)"] ?? burnBare["\(acctLower):\(wk)"] ?? w.ratePerHour.map { $0 * 100 }
            return UsageChipWindow(kind: kind, usedPercent: w.usedPercent, resetsAt: w.resetsAt, ratePerHourPct: rate,
                                   etaThreshold: w.etaThreshold, etaFull: w.etaFull, alert: w.alert, estimated: w.estimated,
                                   label: w.label, durationMins: w.windowDurationMins, serverKind: w.kind)
        }
        func serverKindOf(_ w: UsageAccountWindow) -> String? {
            if let k = w.kind, !k.isEmpty { return k }
            return w.window == "five_hour" ? "5h" : w.window == "seven_day" ? "7d" : nil
        }
        func isShort(_ w: UsageAccountWindow) -> Bool {
            w.windowDurationMins.map { $0 <= 1440 } ?? { let k = serverKindOf(w) ?? ""; return k.hasSuffix("h") || k.hasSuffix("m") }()
        }

        let rows = report?.byAccount ?? []
        var uniqueByFamLabel: [String: Set<String>] = [:], familiesByAcct: [String: Set<UsageProviderFamily>] = [:]
        for r in rows {
            if let fam = UsageProviderFamily.of(vendor: r.vendor, providerId: r.providerId, account: r.account) {
                let low = r.account.lowercased()
                uniqueByFamLabel["\(fam.rawValue):\(r.label)", default: []].insert(low)
                familiesByAcct[low, default: []].insert(fam)
            }
        }

        for row in rows {
            guard let family = UsageProviderFamily.of(vendor: row.vendor, providerId: row.providerId, account: row.account) else { continue }
            let acctLower = row.account.lowercased(), compositeKey = "\(family.rawValue):\(acctLower)"
            if let prevAt = accountMap[compositeKey]?.lastReadingAt, prevAt > (row.lastReadingAt ?? .distantPast) { continue }
            let allServerWins = [row.fiveHour, row.sevenDay, row.mostConstrained].compactMap { $0 } + row.windows
            let anyReset = allServerWins.contains { $0.resetsAt.map { $0 <= now } ?? false }
            var five = row.fiveHour.map { normWin($0, kind: .fiveHour, family: family, acctLower: acctLower) }
            var seven = row.sevenDay.map { normWin($0, kind: .sevenDay, family: family, acctLower: acctLower) }
            var extras: [UsageChipWindow] = []
            if !row.windows.isEmpty {
                if five == nil && seven == nil {
                    let sW = row.windows.first(where: isShort), lW = row.windows.first(where: { !isShort($0) })
                    five = sW.map { normWin($0, kind: .fiveHour, family: family, acctLower: acctLower) }
                    seven = lW.map { normWin($0, kind: .sevenDay, family: family, acctLower: acctLower) }
                    extras = row.windows.filter { $0 != sW && $0 != lW }.map { normWin($0, kind: isShort($0) ? .fiveHour : .sevenDay, family: family, acctLower: acctLower) }
                } else {
                    let fk = five?.serverKind ?? row.fiveHour.flatMap(serverKindOf) ?? "5h"
                    let sk = seven?.serverKind ?? row.sevenDay.flatMap(serverKindOf) ?? "7d"
                    for w in row.windows {
                        let k = serverKindOf(w)
                        if k == fk, five != nil { five = five?.inheritingMetadata(from: normWin(w, kind: .fiveHour, family: family, acctLower: acctLower)) }
                        else if k == sk, seven != nil { seven = seven?.inheritingMetadata(from: normWin(w, kind: .sevenDay, family: family, acctLower: acctLower)) }
                        else if k == fk { five = normWin(w, kind: .fiveHour, family: family, acctLower: acctLower) }
                        else if k == sk { seven = normWin(w, kind: .sevenDay, family: family, acctLower: acctLower) }
                        else if !isShort(w), seven == nil { seven = normWin(w, kind: .sevenDay, family: family, acctLower: acctLower) }
                        else if isShort(w), five == nil { five = normWin(w, kind: .fiveHour, family: family, acctLower: acctLower) }
                        else { extras.append(normWin(w, kind: isShort(w) ? .fiveHour : .sevenDay, family: family, acctLower: acctLower)) }
                    }
                }
            }
            var tightest = UsageChipWindow.tightest(fiveHour: five, sevenDay: seven, now: now)
            if tightest == nil, let mc = row.mostConstrained {
                let kind: UsageChipWindowKind = mc.window == "seven_day" ? .sevenDay : .fiveHour
                let n = normWin(mc, kind: kind, family: family, acctLower: acctLower)
                tightest = n
                if kind == .sevenDay { seven = n } else { five = n }
            }

            let stillBlocked = five?.isBlocked == true || seven?.isBlocked == true || extras.contains(where: \.isBlocked)
            let blockInfoExpired = row.blockInfo.map { ($0.resetsAt.map { $0 <= now } ?? false) && UsageShared.isWindowBlockKind($0.kind) } ?? false
            let blockedWindowReset: Bool = {
                if let b = row.blocked, !b.isEmpty {
                    let mcFive = row.mostConstrained?.window != "seven_day" ? row.mostConstrained?.resetsAt : nil
                    let mcSeven = row.mostConstrained?.window == "seven_day" ? row.mostConstrained?.resetsAt : nil
                    if b == "five_hour" { return (row.fiveHour?.resetsAt ?? mcFive).map { $0 <= now } ?? false }
                    if b == "seven_day" { return (row.sevenDay?.resetsAt ?? mcSeven).map { $0 <= now } ?? false }
                    if blockInfoExpired && !stillBlocked { return true }
                    return UsageShared.isWindowBlockKind(row.blockInfo?.kind) && anyReset && !stillBlocked
                }
                return UsageShared.isBlockedStatus(row.status) && (anyReset || blockInfoExpired) && !stillBlocked
            }()
            let displayLabel = (uniqueByFamLabel["\(family.rawValue):\(row.label)"]?.count ?? 0) > 1 ? "\(row.label) (\(row.account))" : row.label
            let uniqueRowId = (familiesByAcct[acctLower]?.count ?? 0) > 1 ? "\(family.rawValue):\(row.account)" : row.account
            var seeded = UsageRosterAccount(
                id: uniqueRowId, family: family, vendor: UsageShared.resolveVendor(rawVendor: row.vendor, family: family), label: displayLabel,
                status: blockedWindowReset ? "allowed" : row.status, blocked: blockedWindowReset ? nil : row.blocked,
                headroom: (blockedWindowReset || anyReset) ? nil : row.headroom, fiveHour: five, sevenDay: seven, tightestWindow: tightest,
                todayTokens: row.totalTokens, todayCostKrw: row.costKrw, todayEstKrw: row.estKrw, todayCalls: row.calls, lastReadingAt: row.lastReadingAt)
            seeded.planLabel = row.planLabel; seeded.balance = row.balance; seeded.extraWindows = extras
            if !blockedWindowReset, let info = row.blockInfo,
               !(info.resetsAt.map { $0 <= now } == true && (info.kind == "window_exhausted" || info.kind == "window_threshold")) {
                seeded.blockReason = info.reason; seeded.blockResetsAt = info.resetsAt
            }
            accountMap[compositeKey] = seeded
        }

        let familiesWithAccounts = Set(accountMap.values.map(\.family))
        for p in report?.byProvider ?? [] where p.calls > 0 || p.totalTokens > 0 || p.estKrw > 0 || p.costKrw > 0 {
            guard let family = UsageProviderFamily.of(providerId: p.providerId), !familiesWithAccounts.contains(family) else { continue }
            let sid = "\(family.rawValue)-provider", skey = "\(family.rawValue):\(sid)"
            if var ex = accountMap[skey] {
                ex.todayTokens += p.totalTokens; ex.todayCostKrw += p.costKrw; ex.todayEstKrw += p.estKrw; ex.todayCalls += p.calls
                accountMap[skey] = ex
            } else {
                accountMap[skey] = UsageRosterAccount(id: sid, family: family, vendor: family.vendor, label: p.label,
                                                      todayTokens: p.totalTokens, todayCostKrw: p.costKrw, todayEstKrw: p.estKrw, todayCalls: p.calls)
            }
        }

        for (_, reading) in UsageShared.sortedLiveReadings(liveReadings) {
            guard let family = UsageProviderFamily.of(vendor: reading.rawVendor ?? reading.vendor.rawValue, account: reading.account) else { continue }
            if let anchor = reading.at ?? reading.receivedAt, now.timeIntervalSince(anchor) > Self.liveReadingMaxAgeSeconds { continue }
            let wins = UsageShared.activeWindows(from: reading, now: now)
            if wins.allExpired { continue }
            let rawStatus = reading.status?.trimmed, rawBlocked = UsageShared.isBlockedStatus(rawStatus)
            let anyWinExp = (reading.fiveHour != nil && wins.five == nil) || (reading.sevenDay != nil && wins.seven == nil)
            let anyValidBlocked = (wins.five.map { $0.utilization >= 1.0 } ?? false) || (wins.seven.map { $0.utilization >= 1.0 } ?? false)
            let isLiveBlocked = rawBlocked && !(anyWinExp && !anyValidBlocked)
            let normStatus = (rawBlocked && !isLiveBlocked) ? "allowed" : rawStatus

            let familyKeys = accountMap.filter { $0.value.family == family }.map(\.key)
            let (acctKey, rawAcctId): (String, String)
            switch Self.resolveLiveTarget(family: family, readingAccount: reading.account, familyKeys: familyKeys) {
            case .existing(let key): acctKey = key; rawAcctId = accountMap[key]?.id ?? String(key.dropFirst(family.rawValue.count + 1))
            case .create(let id): acctKey = "\(family.rawValue):\(id.lowercased())"; rawAcctId = id
            case .drop: continue
            }

            func liveWin(_ w: DevRateLimitWindowReading, kind: UsageChipWindowKind, existing: UsageChipWindow?) -> UsageChipWindow {
                let pct = UsageShared.clampPct(w.utilization * 100)
                let fallbackReset = existing?.resetsAt.flatMap { $0 > now ? $0 : nil }
                return UsageChipWindow(kind: kind, usedPercent: pct, resetsAt: w.resetsAtDate ?? fallbackReset,
                                       alert: UsageShared.syntheticAlert(forPercent: pct), estimated: w.estimated == true)
                    .inheritingMetadata(from: existing)
            }

            if var ex = accountMap[acctKey] {
                if ex.lastReadingAt.map({ (reading.at ?? .distantPast) >= $0 }) ?? true {
                    if let f = wins.five { ex.fiveHour = liveWin(f, kind: .fiveHour, existing: ex.fiveHour) }
                    if let s = wins.seven { ex.sevenDay = liveWin(s, kind: .sevenDay, existing: ex.sevenDay) }
                    if wins.five != nil || wins.seven != nil { ex.headroom = nil }
                    if let st = normStatus, !st.isEmpty { ex.status = st }
                    if !isLiveBlocked && ex.fiveHour?.isBlocked != true && ex.sevenDay?.isBlocked != true {
                        ex.blocked = nil; ex.blockReason = nil; ex.blockResetsAt = nil
                        if (wins.five != nil || wins.seven != nil) && UsageShared.isBlockedStatus(ex.status) { ex.status = "allowed" }
                    }
                    ex.tightestWindow = UsageChipWindow.tightest(fiveHour: ex.fiveHour, sevenDay: ex.sevenDay, now: now)
                    ex.isLiveReading = reading.at != nil
                    if let rt = reading.at { ex.lastReadingAt = rt }
                    accountMap[acctKey] = ex
                }
            } else {
                let five = wins.five.map { liveWin($0, kind: .fiveHour, existing: nil) }
                let seven = wins.seven.map { liveWin($0, kind: .sevenDay, existing: nil) }
                let collides = accountMap.values.contains { $0.id.lowercased() == rawAcctId.lowercased() && $0.family != family }
                accountMap[acctKey] = UsageRosterAccount(
                    id: collides ? "\(family.rawValue):\(rawAcctId)" : rawAcctId, family: family,
                    vendor: UsageShared.resolveVendor(rawVendor: reading.rawVendor, family: family), label: family.displayName,
                    status: normStatus, fiveHour: five, sevenDay: seven, tightestWindow: UsageChipWindow.tightest(fiveHour: five, sevenDay: seven, now: now),
                    isLiveReading: reading.at != nil, lastReadingAt: reading.at)
            }
        }

        let grouped = Dictionary(grouping: accountMap.values, by: \.family)
        let chips: [ProviderUsageChip] = UsageProviderFamily.allCases.compactMap { family in
            guard var accts = grouped[family], !accts.isEmpty else { return nil }
            let prefId = Self.pickRouterPreferredAccountId(in: accts)
            for i in accts.indices { accts[i].isPreferredByRouter = (accts[i].id == prefId) }
            accts.sort {
                if $0.isPreferredByRouter != $1.isPreferredByRouter { return $0.isPreferredByRouter }
                if $0.isBlocked != $1.isBlocked { return !$0.isBlocked }
                if $0.hasQuotaWindow != $1.hasQuotaWindow { return $0.hasQuotaWindow }
                return $0.todayTokens != $1.todayTokens ? $0.todayTokens > $1.todayTokens : $0.id < $1.id
            }
            let quotaAccts = accts.filter(\.hasQuotaWindow)
            let hasAnyBlocked = accts.contains(where: \.isBlocked)
            let allBlocked = !quotaAccts.isEmpty ? quotaAccts.allSatisfy(\.isBlocked) : (accts.allSatisfy(\.isBlocked) && hasAnyBlocked)
            let hottestOther = accts.filter { $0.id != prefId && ($0.isBlocked || ($0.tightestWindow?.level.isUrgent ?? false)) }.max {
                if $0.level != $1.level { return $0.level < $1.level }
                return ($0.isBlocked ? 101 : ($0.tightestWindow?.usedPercent ?? 0)) < ($1.isBlocked ? 101 : ($1.tightestWindow?.usedPercent ?? 0))
            }
            let hotSummary: String? = hottestOther.map { s in
                s.isBlocked ? "\(s.label) \(s.blockReasonShort ?? "차단")" : s.tightestWindow.map { "\(s.label) \($0.roundedPercent)%" } ?? s.label
            }
            return ProviderUsageChip(
                family: family, accounts: accts, tightestWindow: Self.pickFamilyTightestWindow(in: accts, preferredAccountId: prefId, now: now),
                isBlocked: allBlocked, hasAnyBlockedAccount: hasAnyBlocked, hasHotSeat: !allBlocked && hottestOther != nil,
                hotSeatLevel: allBlocked ? nil : hottestOther?.level, hotSeatSummary: allBlocked ? nil : hotSummary,
                preferredAccountId: prefId, todayTokens: accts.reduce(0) { $0 + $1.todayTokens },
                todayCostKrw: accts.reduce(0) { $0 + $1.todayCostKrw }, todayEstKrw: accts.reduce(0) { $0 + $1.todayEstKrw },
                isLiveReading: accts.contains(where: \.isLiveReading), lastReadingAt: accts.compactMap(\.lastReadingAt).max())
        }

        let effectiveUpdatedAt = updatedAt ?? dailyReport?.until
        return UsageChipsSnapshot(
            chips: chips,
            todayTokens: (periodIsDaily ? dailyReport?.totalTokens : nil) ?? report?.totalTokens ?? 0,
            todayEstKrw: (periodIsDaily ? dailyReport?.estKrw : nil) ?? report?.estKrw ?? 0,
            anomalyCount: report?.anomalies.count ?? 0, backpressureLevel: report?.burnRate?.backpressureLevel,
            updatedAt: effectiveUpdatedAt,
            freshness: UsageFreshness.compute(updatedAt: effectiveUpdatedAt, isOnline: isOnline, hasRefreshError: hasRefreshError, now: now),
            periodIsDaily: periodIsDaily)
    }

    public enum LiveReadingTarget: Equatable, Sendable { case existing(String), create(String), drop }

    static func normalizedLiveAccount(_ raw: String?) -> String {
        raw?.trimmed.lowercased().split(separator: "/").last.map(String.init) ?? ""
    }

    public static func resolveLiveTarget(family: UsageProviderFamily, readingAccount: String?, familyKeys: [String]) -> LiveReadingTarget {
        let prefix = "\(family.rawValue):", raw = readingAccount?.trimmed.lowercased() ?? "", stripped = normalizedLiveAccount(readingAccount)
        let keys = familyKeys.sorted()
        if !raw.isEmpty, keys.contains(prefix + raw) { return .existing(prefix + raw) }
        if !stripped.isEmpty, keys.contains(prefix + stripped) { return .existing(prefix + stripped) }
        if keys.count == 1, let sole = keys.first { return .existing(sole) }
        return keys.isEmpty ? .create(stripped.isEmpty ? "\(family.rawValue)-cli" : stripped) : .drop
    }

    static func pickRouterPreferredAccountId(in accounts: [UsageRosterAccount]) -> String? {
        let eligible = accounts.filter { !$0.isBlocked }
        guard !eligible.isEmpty else { return nil }
        let useHeadroom = eligible.allSatisfy { $0.headroom?.isFinite == true }
        let quant: (Double) -> Int = { Int((min(1_000_000, max(-1_000_000, $0)) * 1000).rounded()) }
        return eligible.sorted { a, b in
            if useHeadroom, let ah = a.headroom, let bh = b.headroom, quant(ah) != quant(bh) { return quant(ah) > quant(bh) }
            let au = a.tightestWindow?.usedPercent ?? -1, bu = b.tightestWindow?.usedPercent ?? -1
            if au >= 0 && bu >= 0, Int((au * 1000).rounded()) != Int((bu * 1000).rounded()) { return Int((au * 1000).rounded()) < Int((bu * 1000).rounded()) }
            if (au >= 0) != (bu >= 0) { return au >= 0 }
            if a.todayCalls != b.todayCalls { return a.todayCalls > b.todayCalls }
            if a.todayTokens != b.todayTokens { return a.todayTokens > b.todayTokens }
            let ar = a.tightestWindow?.resetsAt != nil, br = b.tightestWindow?.resetsAt != nil
            return ar != br ? ar : a.id < b.id
        }.first?.id
    }

    private static func pickFamilyTightestWindow(in accounts: [UsageRosterAccount], preferredAccountId: String?, now: Date) -> UsageChipWindow? {
        if let prefId = preferredAccountId, let w = accounts.first(where: { $0.id == prefId })?.tightestWindow { return w }
        let open = accounts.filter { !$0.isBlocked }.compactMap(\.tightestWindow)
        if let first = open.first {
            return open.dropFirst().reduce(first) { cur, cand in
                if abs(cand.usedPercent - cur.usedPercent) > 0.001 { return cand.usedPercent < cur.usedPercent ? cand : cur }
                return cand.isTighter(than: cur, now: now) ? cand : cur
            }
        }
        let all = accounts.compactMap(\.tightestWindow)
        return all.first.map { first in all.dropFirst().reduce(first) { $1.isTighter(than: $0, now: now) ? $1 : $0 } }
    }
}

// MARK: - Responsive Collapse Engine

public enum UsageChipsDisplayMode: String, Sendable, Hashable { case detailed, compact, overflow }

public struct UsageChipWidthSpec: Sendable, Hashable {
    public var id: String; public var urgent: Bool; public var detailedWidth: Double; public var compactWidth: Double
    public init(id: String, urgent: Bool, detailedWidth: Double, compactWidth: Double) {
        self.id = id; self.urgent = urgent; self.detailedWidth = detailedWidth; self.compactWidth = compactWidth
    }
}

public struct UsageChipsLayoutResult: Sendable, Hashable {
    public var mode: UsageChipsDisplayMode; public var visibleIds: [String]; public var collapsedIds: [String]
    public init(mode: UsageChipsDisplayMode, visibleIds: [String], collapsedIds: [String]) {
        self.mode = mode; self.visibleIds = visibleIds; self.collapsedIds = collapsedIds
    }
}

public enum UsageChipsLayout {
    public static let defaultSlack: Double = 4

    public static func choose(availableWidth: Double, chips: [UsageChipWidthSpec], chipGap: Double = 6,
                              overflowChipWidth: Double = 32, slack: Double = defaultSlack) -> UsageChipsLayoutResult {
        guard !chips.isEmpty else { return UsageChipsLayoutResult(mode: .detailed, visibleIds: [], collapsedIds: []) }
        let allIds = chips.map(\.id), room = availableWidth - slack
        if rowWidth(chips.map(\.detailedWidth), gap: chipGap) <= room { return UsageChipsLayoutResult(mode: .detailed, visibleIds: allIds, collapsedIds: []) }
        let compactTotal = rowWidth(chips.map(\.compactWidth), gap: chipGap)
        if compactTotal <= room || chips.count <= 1 { return UsageChipsLayoutResult(mode: .compact, visibleIds: allIds, collapsedIds: []) }
        let collapsed = pickCollapsedChips(chips: chips, overflowWidth: compactTotal - room, overflowChipWidth: overflowChipWidth, chipGap: chipGap)
        let set = Set(collapsed)
        return UsageChipsLayoutResult(mode: .overflow, visibleIds: allIds.filter { !set.contains($0) }, collapsedIds: collapsed)
    }

    public static func pickCollapsedChips(chips: [UsageChipWidthSpec], overflowWidth: Double, overflowChipWidth: Double, chipGap: Double) -> [String] {
        guard overflowWidth > 0 else { return [] }
        let needed = overflowWidth + overflowChipWidth + chipGap
        var collapsed: [String] = [], freed = 0.0
        for chip in chips.filter({ !$0.urgent }).reversed() + chips.filter(\.urgent).reversed() {
            if freed >= needed { break }
            collapsed.append(chip.id); freed += chip.compactWidth + chipGap
        }
        return collapsed
    }

    public static func estimatedWidthSpec(for chip: ProviderUsageChip, fontScale: Double = 1.0) -> UsageChipWidthSpec {
        let scale = max(1.0, fontScale)
        let textW: (String, Double) -> Double = { s, asc in s.unicodeScalars.reduce(0.0) { $0 + ($1.isASCII ? asc : 10.5) } * scale }
        let pctWidth = max((chip.isBlocked ? 23.0 : 18.0) * scale, textW(chip.percentText, 6.2))
        let estW = (chip.isEstimated && !chip.isBlocked) ? (4 + 28 * scale) : 0
        let compact = 18 + 12 * scale + pctWidth
        let detailed = 24 + 12 * scale + textW(chip.family.shortLabel, 6.5) + pctWidth + estW
        return UsageChipWidthSpec(id: chip.id, urgent: chip.level.isUrgent, detailedWidth: detailed.rounded(.up), compactWidth: compact.rounded(.up))
    }

    private static func rowWidth(_ widths: [Double], gap: Double) -> Double {
        widths.isEmpty ? 0 : widths.reduce(0, +) + gap * Double(widths.count - 1)
    }
}

// MARK: - Formatting & Overlay Deep-Link State

public enum UsageChipsFormat {
    public static func resetCountdown(to target: Date?, now: Date = .now) -> String? {
        target.map { UsageShared.countdown(to: $0, now: now, includeHoursWithDays: true) ?? "곧" }
    }
    public static func resetSentence(to target: Date?, now: Date = .now) -> String? {
        target.map { UsageShared.countdown(to: $0, now: now, includeHoursWithDays: true).map { "\($0) 후 리셋" } ?? "곧 리셋" }
    }
    public static func windowLabel(durationMins mins: Int) -> String? {
        guard mins > 0 else { return nil }
        if mins == 10_080 { return "주간" }
        if mins % 1440 == 0 { return "\(mins / 1440)일" }
        return mins % 60 == 0 ? "\(mins / 60)시간" : "\(mins)분"
    }
    public static func resetClock(_ target: Date?, now: Date = .now, calendar: Calendar = .current) -> String? {
        guard let target, target > now else { return nil }
        let c = calendar.dateComponents([.month, .day, .hour, .minute], from: target)
        let hm = String(format: "%02d:%02d", c.hour ?? 0, c.minute ?? 0)
        return calendar.isDate(target, inSameDayAs: now) ? "\(hm)에 초기화" : "\(c.month ?? 0)/\(c.day ?? 0) \(hm) 초기화"
    }
    public static func appendReset(_ text: String, resetsAt: Date?, now: Date = .now, calendar: Calendar = .current) -> String {
        resetClock(resetsAt, now: now, calendar: calendar).map { "\(text) · \($0)" } ?? text
    }
    public static func limitLine(label: String, usedPercent: Double, resetsAt: Date?, estimated: Bool = false,
                                 now: Date = .now, calendar: Calendar = .current) -> String {
        let used = Int(UsageShared.clampPct(usedPercent).rounded()), tilde = estimated ? "~" : ""
        let head = used >= 100 ? "\(label) 한도 \(tilde)100% 소진"
            : "\(label.hasSuffix("시간") ? "\(label) 창" : label) \(tilde)\(100 - used)% 남음"
        return appendReset(head, resetsAt: resetsAt, now: now, calendar: calendar)
    }
    public static func ageMinutesLabel(_ minutes: Int) -> String {
        if minutes <= 0 { return "방금" }
        if minutes < 60 { return "\(minutes)분 전" }
        let h = minutes / 60
        return h < 24 ? "\(h)시간 전" : "\(h / 24)일 전"
    }
}

public struct UsageOverlayRouteState: Sendable, Hashable {
    public enum PendingOverlay: String, Sendable, Hashable { case usage, usageRoster }
    public enum DismissedModal: String, Sendable, Hashable { case usage, usageRoster, otherModal }

    public var showUsage = false; public var showUsageRoster = false; public var focusedFamily: UsageProviderFamily? = nil
    public var pendingOverlay: PendingOverlay? = nil
    public var dismissUsageNonce = 0; public var dismissRosterNonce = 0; public var dismissOtherModalsNonce = 0
    public var usageRequestNonce = 0; public var rosterRequestNonce = 0

    public init(showUsage: Bool = false, showUsageRoster: Bool = false, focusedFamily: UsageProviderFamily? = nil,
                pendingOverlay: PendingOverlay? = nil, dismissUsageNonce: Int = 0, dismissRosterNonce: Int = 0,
                dismissOtherModalsNonce: Int = 0, usageRequestNonce: Int = 0, rosterRequestNonce: Int = 0) {
        self.showUsage = showUsage; self.showUsageRoster = showUsageRoster; self.focusedFamily = focusedFamily
        self.pendingOverlay = pendingOverlay; self.dismissUsageNonce = dismissUsageNonce; self.dismissRosterNonce = dismissRosterNonce
        self.dismissOtherModalsNonce = dismissOtherModalsNonce; self.usageRequestNonce = usageRequestNonce; self.rosterRequestNonce = rosterRequestNonce
    }

    public mutating func dismissUsageOverlaysOnly() {
        pendingOverlay = nil; showUsage = false; showUsageRoster = false; focusedFamily = nil
        dismissUsageNonce &+= 1; dismissRosterNonce &+= 1
    }

    public mutating func dismissAllOverlays() { dismissUsageOverlaysOnly(); dismissOtherModalsNonce &+= 1 }

    public mutating func applyDeepLinkHost(_ host: String?, hasActiveLocalRosterPopover: Bool = false,
                                           hasActiveLocalUsageSheet: Bool = false, hasActiveOtherModal: Bool = false) {
        switch host?.lowercased() {
        case "usage":
            focusedFamily = nil
            let rosterOpen = showUsageRoster || hasActiveLocalRosterPopover
            if rosterOpen || hasActiveOtherModal {
                pendingOverlay = .usage
                if rosterOpen { showUsageRoster = false; dismissRosterNonce &+= 1 }
                if hasActiveOtherModal { dismissOtherModalsNonce &+= 1 }
            } else {
                pendingOverlay = nil; dismissRosterNonce &+= 1; dismissOtherModalsNonce &+= 1
                if !hasActiveLocalUsageSheet { showUsage = true; usageRequestNonce &+= 1 }
            }
        case "usage-roster":
            focusedFamily = nil
            let usageOpen = showUsage || hasActiveLocalUsageSheet
            if usageOpen || hasActiveOtherModal {
                pendingOverlay = .usageRoster
                if usageOpen { showUsage = false; dismissUsageNonce &+= 1 }
                if hasActiveOtherModal { dismissOtherModalsNonce &+= 1 }
            } else {
                pendingOverlay = nil; dismissUsageNonce &+= 1; dismissOtherModalsNonce &+= 1
                showUsageRoster = true; rosterRequestNonce &+= 1
            }
        case "approvals", "pair": dismissUsageOverlaysOnly()
        case "room", "dev", "todos", "board", "rooms", "ledger", "spending", "calendar", "docs", "more": dismissAllOverlays()
        default: break
        }
    }

    public mutating func consumePendingOverlayAfterDismiss(dismissed: DismissedModal) {
        switch (dismissed, pendingOverlay) {
        case (.usage, .usageRoster), (.otherModal, .usageRoster):
            pendingOverlay = nil; showUsageRoster = true; rosterRequestNonce &+= 1
        case (.usageRoster, .usage), (.otherModal, .usage):
            pendingOverlay = nil; showUsage = true; usageRequestNonce &+= 1
        default: break
        }
    }
}
