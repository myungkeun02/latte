import Foundation

/// Internal shared helpers deduplicating percentage clamping, window labeling, countdown math,
/// and live rate-limit normalization across `UsageTelemetry` and `UsageChips`.
enum UsageShared {
    static func clampPct(_ v: Double) -> Double { v.isFinite ? min(100, max(0, v)) : 0 }
    static func isBlockedStatus(_ status: String?) -> Bool {
        let s = status?.lowercased()
        return s == "rejected" || s == "blocked"
    }
    static func isWindowBlockKind(_ kind: String?) -> Bool {
        guard let kind else { return true }
        return kind == "window_exhausted" || kind == "window_threshold" || kind == "rate_limit"
    }
    static func syntheticAlert(forPercent pct: Double) -> String {
        if pct >= 100 { return "blocked" }
        if pct > 90 { return "over" }
        return pct >= 70 ? "approaching" : "none"
    }
    static func windowLabel(label: String?, durationMins: Int?, kindOrWindow: String?, fallback: String) -> String {
        if let l = label?.nonEmptyTrimmed { return l }
        if let mins = durationMins, let derived = UsageChipsFormat.windowLabel(durationMins: mins) { return derived }
        return switch kindOrWindow {
        case "five_hour", "5h": "5시간"
        case "seven_day", "7d": "주간"
        case "30d": "30일"
        default: kindOrWindow ?? fallback
        }
    }
    static func countdown(to target: Date, now: Date, includeHoursWithDays: Bool) -> String? {
        let sec = target.timeIntervalSince(now)
        guard sec.isFinite, sec > 60 else { return nil }
        let rawMins = (sec / 60).rounded(.up)
        let mins = rawMins >= Double(Int.max) ? Int.max : Int(rawMins)
        if mins < 60 { return "\(mins)분" }
        let h = mins / 60, m = mins % 60
        if h < 24 { return m > 0 ? "\(h)시간 \(m)분" : "\(h)시간" }
        let d = h / 24, rh = h % 24
        return (includeHoursWithDays && rh > 0) ? "\(d)일 \(rh)시간" : "\(d)일"
    }
    static func sortedLiveReadings(_ liveReadings: [String: DevLiveRateLimitReading]) -> [(key: String, value: DevLiveRateLimitReading)] {
        liveReadings.sorted {
            let a = $0.value.at ?? .distantPast, b = $1.value.at ?? .distantPast
            return a != b ? a < b : $0.key < $1.key
        }
    }
    static func activeWindows(from r: DevLiveRateLimitReading, now: Date) -> (five: DevRateLimitWindowReading?, seven: DevRateLimitWindowReading?, allExpired: Bool) {
        let five = r.fiveHour.flatMap { $0.resetsAtDate.map { $0 > now } ?? true ? $0 : nil }
        let seven = r.sevenDay.flatMap { $0.resetsAtDate.map { $0 > now } ?? true ? $0 : nil }
        let had = r.fiveHour != nil || r.sevenDay != nil
        return (five, seven, had && five == nil && seven == nil)
    }
    static func resolveVendor(rawVendor: String?, family: UsageProviderFamily) -> Vendor {
        let rv = rawVendor?.trimmed.lowercased()
        if rv == "google" || rv == "gemini" { return .gemini }
        if let rv, let v = Vendor(rawValue: rv) { return v }
        return family.vendor
    }
    static func matchesWindowKey(_ w: UsageAccountWindow, _ rawKey: String) -> Bool {
        let k = rawKey.lowercased(), wk = w.kind?.lowercased(), ww = w.window?.lowercased()
        if wk == k || ww == k { return true }
        if (k == "5h" || k == "five_hour") && (wk == "5h" || ww == "five_hour") { return true }
        return (k == "7d" || k == "seven_day") && (wk == "7d" || ww == "seven_day")
    }
    static func cacheHitRate(input: Double, cacheRead: Double) -> Double? {
        guard cacheRead > 0 else { return nil }
        let denom = input + cacheRead
        return denom > 0 ? cacheRead / denom : nil
    }
}

public struct UsageWindowTotals: Sendable, Hashable {
    public var since: Date?
    public var calls: Double; public var failures: Double; public var llmCalls: Double; public var devStudioTurns: Double
    public var inputTokens: Double; public var outputTokens: Double; public var cacheReadTokens: Double; public var cacheWriteTokens: Double
    public var totalTokens: Double; public var costKrw: Double; public var costUsd: Double; public var estKrw: Double

    public var failureRate: Double { let d = calls + failures; return d > 0 ? failures / d : 0 }
    public var cacheHitRate: Double? { UsageShared.cacheHitRate(input: inputTokens, cacheRead: cacheReadTokens) }
}

public struct UsageProviderRow: Sendable, Hashable, Identifiable {
    public var providerId: String
    public var calls: Double; public var failures: Double
    public var inputTokens: Double; public var outputTokens: Double; public var cacheReadTokens: Double; public var cacheWriteTokens: Double
    public var totalTokens: Double; public var costKrw: Double; public var costUsd: Double; public var estKrw: Double
    public var sources: [String]
    public var id: String { providerId }

    public var label: String {
        if providerId.trimmed.lowercased() == "opencode-go" { return "OpenCode Go" }
        return switch Vendor.from(providerId: providerId) {
        case .claude: "Claude (Anthropic)"
        case .codex: "Codex (OpenAI)"
        case .gemini: "Gemini (Google)"
        case .agy: "Antigravity"
        case .opencode: "OpenCode"
        case .deepseek: "DeepSeek"
        case .kimi: "Kimi (Moonshot)"
        case .grok: "Grok (xAI)"
        case .cursor: "Cursor"
        case .copilot: "GitHub Copilot"
        case .qwen: "Qwen"
        case nil: providerId
        }
    }
    public var vendor: Vendor? { Vendor.from(providerId: providerId) }
    public var cacheHitRate: Double? { UsageShared.cacheHitRate(input: inputTokens, cacheRead: cacheReadTokens) }
}

public struct UsageAccountWindow: Sendable, Hashable {
    public var window: String?; public var utilization: Double; public var usedPercent: Double; public var resetsAt: Date?
    public var ratePerHour: Double?; public var etaThreshold: Date?; public var etaFull: Date?; public var alert: String
    public var estimated: Bool = false; public var kind: String? = nil; public var label: String? = nil
    public var windowDurationMins: Int? = nil; public var remainingPercent: Double? = nil

    public init(window: String? = nil, utilization: Double, usedPercent: Double, resetsAt: Date? = nil, ratePerHour: Double? = nil,
                etaThreshold: Date? = nil, etaFull: Date? = nil, alert: String = "none", estimated: Bool = false,
                kind: String? = nil, label: String? = nil, windowDurationMins: Int? = nil, remainingPercent: Double? = nil) {
        self.window = window; self.utilization = utilization; self.usedPercent = usedPercent; self.resetsAt = resetsAt
        self.ratePerHour = ratePerHour; self.etaThreshold = etaThreshold; self.etaFull = etaFull; self.alert = alert
        self.estimated = estimated; self.kind = kind; self.label = label; self.windowDurationMins = windowDurationMins; self.remainingPercent = remainingPercent
    }

    public var windowLabel: String { UsageShared.windowLabel(label: label, durationMins: windowDurationMins, kindOrWindow: kind ?? window, fallback: "윈도우") }
    public var safeUsedPercent: Double { UsageShared.clampPct(usedPercent) }
    public var roundedPercent: Int { Int(safeUsedPercent.rounded()) }
    public var remaining: Double { remainingPercent.flatMap { $0.isFinite ? UsageShared.clampPct($0) : nil } ?? max(0, 100 - safeUsedPercent) }
    public func limitLine(now: Date = .now, calendar: Calendar = .current) -> String {
        UsageChipsFormat.limitLine(label: windowLabel, usedPercent: usedPercent, resetsAt: resetsAt, estimated: estimated, now: now, calendar: calendar)
    }
    public var isAtRisk: Bool { alert == "approaching" || alert == "over" || alert == "blocked" || usedPercent >= 80 }
}

public struct UsageAccountRow: Sendable, Hashable, Identifiable {
    public var account: String; public var vendor: String; public var providerId: String; public var label: String
    public var status: String?; public var blocked: String?; public var headroom: Double?
    public var calls: Double; public var failures: Double; public var inputTokens: Double; public var outputTokens: Double
    public var cacheReadTokens: Double; public var cacheWriteTokens: Double; public var totalTokens: Double
    public var costKrw: Double; public var costUsd: Double; public var estKrw: Double
    public var fiveHour: UsageAccountWindow?; public var sevenDay: UsageAccountWindow?; public var mostConstrained: UsageAccountWindow?
    public var lastReadingAt: Date?
    public var budget: UsageAccountBudget? = nil; public var balance: UsageAccountBalance? = nil; public var balanceError: String? = nil
    public var usageWindows: UsageAccountPeriods? = nil; public var plan: String? = nil; public var planLabel: String? = nil
    public var windows: [UsageAccountWindow] = []; public var blockInfo: UsageBlockInfo? = nil
    public var id: String { account }

    public var planDisplay: String { UsageBlockInfo.planDisplay(planLabel) }
    public var isPlanUnknown: Bool { UsageBlockInfo.isUnknownPlan(planLabel) }
    public var displayWindows: [UsageAccountWindow] { windows.isEmpty ? [fiveHour, sevenDay].compactMap { $0 } : windows }

    public func blockReasonLine(now: Date = .now, calendar: Calendar = .current) -> String? {
        guard isBlocked else { return nil }
        if let info = blockInfo, !info.reason.isEmpty { return UsageChipsFormat.appendReset(info.reason, resetsAt: info.resetsAt, now: now, calendar: calendar) }
        if let w = displayWindows.filter({ $0.alert == "blocked" || $0.usedPercent >= 100 }).max(by: { $0.usedPercent < $1.usedPercent }) {
            return w.limitLine(now: now, calendar: calendar)
        }
        return UsageBlockInfo.legacyReason(blocked)
    }

    public var matchedVendor: Vendor? {
        Vendor.from(providerId: vendor) ?? Vendor.from(modelName: vendor) ?? Vendor.from(providerId: providerId) ?? Vendor.from(modelName: providerId) ?? Vendor.from(modelName: account)
    }
    public var resolvedVendor: Vendor { matchedVendor ?? .claude }
    public var isBlocked: Bool { blocked != nil || blockInfo != nil || mostConstrained?.alert == "blocked" }
    public var peakPercent: Double { ([fiveHour, sevenDay, mostConstrained].compactMap { $0 } + windows).map(\.safeUsedPercent).max() ?? 0 }
}

public struct UsageAccountBudget: Sendable, Hashable {
    public var dailyKrw: Double; public var monthlyKrw: Double; public var usedTodayKrw: Double; public var usedMonthKrw: Double
    public var remainingTodayKrw: Double; public var remainingMonthKrw: Double; public var dailyPct: Double; public var monthlyPct: Double
    public init(dailyKrw: Double, monthlyKrw: Double, usedTodayKrw: Double, usedMonthKrw: Double,
                remainingTodayKrw: Double, remainingMonthKrw: Double, dailyPct: Double, monthlyPct: Double) {
        self.dailyKrw = dailyKrw; self.monthlyKrw = monthlyKrw; self.usedTodayKrw = usedTodayKrw; self.usedMonthKrw = usedMonthKrw
        self.remainingTodayKrw = remainingTodayKrw; self.remainingMonthKrw = remainingMonthKrw; self.dailyPct = dailyPct; self.monthlyPct = monthlyPct
    }
}

public struct UsageBlockInfo: Sendable, Hashable {
    public var reason: String; public var resetsAt: Date?; public var kind: String?; public var windowKind: String?
    public init(reason: String, resetsAt: Date? = nil, kind: String? = nil, windowKind: String? = nil) {
        self.reason = reason; self.resetsAt = resetsAt; self.kind = kind; self.windowKind = windowKind
    }
    public static let unknownPlanLabel = "플랜 확인 안 됨"
    public static func isUnknownPlan(_ label: String?) -> Bool { planDisplay(label) == unknownPlanLabel }
    public static func planDisplay(_ label: String?) -> String { label?.nonEmptyTrimmed ?? unknownPlanLabel }
    public static func legacyReason(_ raw: String?) -> String {
        switch raw?.lowercased() {
        case "five_hour", "5h": "5시간 한도 소진"
        case "seven_day", "7d": "주간 한도 소진"
        case "30d": "30일 한도 소진"
        case "cooldown": "쿨다운 중"
        case "auth": "인증 만료"
        case "budget": "예산 초과"
        case "balance": "잔액 부족"
        default: "한도 도달로 차단됨"
        }
    }
}

public struct UsageAccountBalance: Sendable, Hashable {
    public var currency: String; public var total: Double; public var granted: Double?; public var toppedUp: Double?; public var fetchedAt: Date?
    public init(currency: String, total: Double, granted: Double?, toppedUp: Double?, fetchedAt: Date?) {
        self.currency = currency; self.total = total; self.granted = granted; self.toppedUp = toppedUp; self.fetchedAt = fetchedAt
    }
    public var totalLabel: String { Self.money(total, currency) }
    public var remainingLabel: String { "잔액 \(totalLabel)" }
    public static func money(_ v: Double, _ currency: String) -> String {
        let safe = v.isFinite ? v : 0
        return switch currency.uppercased() {
        case "USD": String(format: "$%.2f", safe)
        case "CNY": String(format: "¥%.2f", safe)
        case "KRW": UsageFormat.krw(safe)
        default: String(format: "%.2f %@", safe, currency)
        }
    }
}

public struct UsageAccountPeriod: Sendable, Hashable {
    public var calls: Double; public var totalTokens: Double; public var costUsd: Double; public var estKrw: Double
    public init(calls: Double, totalTokens: Double, costUsd: Double, estKrw: Double) {
        self.calls = calls; self.totalTokens = totalTokens; self.costUsd = costUsd; self.estKrw = estKrw
    }
}

public struct UsageAccountPeriods: Sendable, Hashable {
    public var today: UsageAccountPeriod; public var last7d: UsageAccountPeriod; public var last30d: UsageAccountPeriod
    public init(today: UsageAccountPeriod, last7d: UsageAccountPeriod, last30d: UsageAccountPeriod) {
        self.today = today; self.last7d = last7d; self.last30d = last30d
    }
}

public struct UsageSessionRow: Sendable, Hashable, Identifiable {
    public var sessionId: String; public var host: String?; public var title: String?; public var repoName: String?; public var worktree: Bool
    public var botId: String?; public var botName: String?; public var taskId: String?; public var vendor: String; public var model: String
    public var turns: Int; public var failures: Int; public var inputTokens: Double; public var outputTokens: Double
    public var cacheReadTokens: Double; public var cacheWriteTokens: Double; public var totalTokens: Double
    public var costUsd: Double; public var estKrw: Double; public var lastAt: Date?
    public var id: String { sessionId }
    public var matchedVendor: Vendor? { Vendor.from(providerId: vendor) ?? Vendor.from(modelName: vendor) ?? Vendor.from(modelName: model) }
    public var resolvedVendor: Vendor { matchedVendor ?? .claude }
    public var displayTitle: String {
        if let t = title, !t.isEmpty { return t }
        return (repoName?.isEmpty == false ? repoName! : sessionId)
    }
    public var compactBadge: String {
        let tok = UsageFormat.compactTokens(totalTokens)
        return estKrw >= 100 ? "\(tok) · \(UsageFormat.krw(estKrw))" : "\(tok) tok"
    }
}

public struct UsageTaskRow: Sendable, Hashable, Identifiable {
    public var taskId: String; public var kind: String; public var title: String; public var botId: String?; public var botName: String?
    public var calls: Double; public var failures: Double; public var inputTokens: Double; public var outputTokens: Double
    public var totalTokens: Double; public var costUsd: Double; public var estKrw: Double
    public var id: String { "\(kind):\(taskId)" }
    public var kindLabel: String {
        switch kind {
        case "bot_work": "봇 개발"
        case "llm_task": "작업"
        case "llm_purpose": "용도"
        default: kind
        }
    }
}

public struct UsageBurnRateAccount: Sendable, Hashable, Identifiable {
    public var account: String; public var vendor: String; public var window: String; public var usedPercent: Double
    public var ratePerHourPct: Double?; public var projectedThresholdAt: Date?; public var projectedFullAt: Date?; public var resetsAt: Date?
    public var alert: String; public var kind: String? = nil; public var label: String? = nil
    public var windowDurationMins: Int? = nil; public var remainingPercent: Double? = nil
    public var id: String { "\(account):\(window)" }
    public var resolvedVendor: Vendor? { Vendor.from(providerId: vendor) ?? Vendor.from(modelName: vendor) ?? Vendor.from(modelName: account) }
    public var windowLabel: String { UsageShared.windowLabel(label: label, durationMins: windowDurationMins, kindOrWindow: kind ?? window, fallback: "5시간") }
}

public struct UsageBurnRate: Sendable, Hashable {
    public var tokensPerHour1h: Double; public var tokensPerHour24h: Double; public var estKrwPerHour: Double
    public var estKrwPerDay: Double; public var projectedMonthEstKrw: Double; public var accounts: [UsageBurnRateAccount]
    public var backpressureLevel: String; public var backpressureReasons: [String]; public var deferredJobs: [String]
    public var backpressureLabel: String {
        switch backpressureLevel {
        case "critical": "긴급 제한"
        case "tight": "여유 적음"
        default: "정상"
        }
    }
}

public struct UsageAnomaly: Sendable, Hashable, Identifiable {
    public var id: String; public var kind: String; public var severity: String; public var subject: String
    public var summary: String; public var recommendedAction: String; public var detectedAt: Date?
    public var isCritical: Bool { severity == "critical" }
    public var kindLabel: String {
        switch kind {
        case "token_spike": "토큰 급증"
        case "runaway_loop": "반복 루프 의심"
        case "failure_storm": "실패 급증"
        case "limit_imminent": "한도 임박"
        default: "주의"
        }
    }
    public var symbol: String {
        switch kind {
        case "token_spike": "flame.fill"
        case "runaway_loop": "arrow.triangle.2.circlepath.circle.fill"
        case "failure_storm": "bolt.trianglebadge.exclamationmark.fill"
        case "limit_imminent": "gauge.with.dots.needle.100percent"
        default: "exclamationmark.triangle.fill"
        }
    }
}

public struct UsageBreakdownRow: Sendable, Hashable, Identifiable {
    public var id: String; public var name: String; public var detail: String?
    public var calls: Double; public var failures: Double; public var totalTokens: Double
    public var cost: Double; public var est: Double; public var subscription: Bool; public var vendor: String?
}

public struct UsageSeriesPoint: Sendable, Hashable, Identifiable {
    public var key: String; public var label: String; public var calls: Double; public var failures: Double; public var estKrw: Double
    public var id: String { key }
}

public struct UsageReport: Sendable, Hashable {
    public var period: String; public var since: Date?; public var until: Date?
    public var calls: Double; public var failures: Double; public var failureRate: Double
    public var llmCalls: Double; public var devStudioTurns: Double
    public var costKrw: Double; public var costUsd: Double; public var estKrw: Double
    public var inputTokens: Double; public var outputTokens: Double; public var cacheReadTokens: Double
    public var cacheWriteTokens: Double; public var totalTokens: Double; public var cacheHitRate: Double?
    public var budget: Double?; public var hourly: Bool; public var daily: [UsageSeriesPoint]
    public var todayWindow: UsageWindowTotals?; public var last7dWindow: UsageWindowTotals?; public var last30dWindow: UsageWindowTotals?
    public var byProvider: [UsageProviderRow]; public var byAccount: [UsageAccountRow]
    public var byModel: [UsageBreakdownRow]; public var byPurpose: [UsageBreakdownRow]; public var byBot: [UsageBreakdownRow]
    public var bySession: [UsageSessionRow]; public var byTask: [UsageTaskRow]
    public var burnRate: UsageBurnRate?; public var anomalies: [UsageAnomaly]; public var errors: [(kind: String, count: Int)]

    public static func == (lhs: UsageReport, rhs: UsageReport) -> Bool {
        lhs.period == rhs.period && lhs.since == rhs.since && lhs.until == rhs.until
            && lhs.calls == rhs.calls && lhs.failures == rhs.failures && lhs.failureRate == rhs.failureRate
            && lhs.llmCalls == rhs.llmCalls && lhs.devStudioTurns == rhs.devStudioTurns
            && lhs.costKrw == rhs.costKrw && lhs.costUsd == rhs.costUsd && lhs.estKrw == rhs.estKrw
            && lhs.inputTokens == rhs.inputTokens && lhs.outputTokens == rhs.outputTokens
            && lhs.cacheReadTokens == rhs.cacheReadTokens && lhs.cacheWriteTokens == rhs.cacheWriteTokens
            && lhs.totalTokens == rhs.totalTokens && lhs.cacheHitRate == rhs.cacheHitRate && lhs.budget == rhs.budget
            && lhs.hourly == rhs.hourly && lhs.daily == rhs.daily && lhs.todayWindow == rhs.todayWindow
            && lhs.last7dWindow == rhs.last7dWindow && lhs.last30dWindow == rhs.last30dWindow
            && lhs.byProvider == rhs.byProvider && lhs.byAccount == rhs.byAccount
            && lhs.byModel == rhs.byModel && lhs.byPurpose == rhs.byPurpose && lhs.byBot == rhs.byBot
            && lhs.bySession == rhs.bySession && lhs.byTask == rhs.byTask
            && lhs.burnRate == rhs.burnRate && lhs.anomalies == rhs.anomalies
            && lhs.errors.count == rhs.errors.count && zip(lhs.errors, rhs.errors).allSatisfy { $0.kind == $1.kind && $0.count == $1.count }
    }

    public func hash(into hasher: inout Hasher) {
        hasher.combine(period); hasher.combine(since); hasher.combine(until); hasher.combine(calls); hasher.combine(failures)
        hasher.combine(failureRate); hasher.combine(llmCalls); hasher.combine(devStudioTurns); hasher.combine(costKrw)
        hasher.combine(costUsd); hasher.combine(estKrw); hasher.combine(inputTokens); hasher.combine(outputTokens)
        hasher.combine(cacheReadTokens); hasher.combine(cacheWriteTokens); hasher.combine(totalTokens); hasher.combine(cacheHitRate)
        hasher.combine(budget); hasher.combine(hourly); hasher.combine(daily); hasher.combine(todayWindow)
        hasher.combine(last7dWindow); hasher.combine(last30dWindow); hasher.combine(byProvider); hasher.combine(byAccount)
        hasher.combine(byModel); hasher.combine(byPurpose); hasher.combine(byBot); hasher.combine(bySession); hasher.combine(byTask)
        hasher.combine(burnRate); hasher.combine(anomalies); hasher.combine(errors.count)
        for e in errors { hasher.combine(e.kind); hasher.combine(e.count) }
    }

    public var isEmpty: Bool {
        calls == 0 && totalTokens == 0 && byModel.isEmpty && byProvider.isEmpty && bySession.isEmpty && byAccount.isEmpty
    }
    public var sessionMap: [String: UsageSessionRow] {
        Dictionary(bySession.map { ($0.sessionId, $0) }, uniquingKeysWith: { a, _ in a })
    }

    public init(_ j: JSONValue, purposeLabel: (String) -> String? = { _ in nil }) {
        func str(_ v: JSONValue?, _ k: String) -> String? { v?[k]?.nonEmptyString }
        func num(_ v: JSONValue?, _ k: String) -> Double? { v?[k]?.double }
        func int(_ v: JSONValue?, _ k: String) -> Int? { v?[k]?.int }
        func bool(_ v: JSONValue?, _ k: String) -> Bool? { v?[k]?.bool }
        func arr(_ v: JSONValue?, _ k: String) -> [JSONValue] { v?[k]?.array ?? [] }
        func date(_ v: JSONValue?, _ k: String) -> Date? { v?[k]?.date }
        func costOf(_ r: JSONValue) -> Double { num(r, "costKrw") ?? (num(r, "costUsd") ?? 0) * 1400 }
        func toks(_ r: JSONValue) -> (inp: Double, out: Double, cr: Double, cw: Double, tot: Double) {
            let inp = num(r, "inputTokens") ?? 0, out = num(r, "outputTokens") ?? 0
            return (inp, out, num(r, "cacheReadTokens") ?? 0, num(r, "cacheWriteTokens") ?? 0, num(r, "totalTokens") ?? (inp + out))
        }
        func parseWindow(_ w: JSONValue?) -> UsageWindowTotals? {
            guard let w, case .object = w else { return nil }
            let tk = toks(w)
            return UsageWindowTotals(since: date(w, "since"), calls: num(w, "calls") ?? 0, failures: num(w, "failures") ?? 0,
                                     llmCalls: num(w, "llmCalls") ?? 0, devStudioTurns: num(w, "devStudioTurns") ?? 0,
                                     inputTokens: tk.inp, outputTokens: tk.out, cacheReadTokens: tk.cr, cacheWriteTokens: tk.cw,
                                     totalTokens: tk.tot, costKrw: costOf(w), costUsd: num(w, "costUsd") ?? 0, estKrw: num(w, "estKrw") ?? 0)
        }
        func parseAccountWindow(_ w: JSONValue?, fallbackWindow: String? = nil) -> UsageAccountWindow? {
            guard let w, case .object = w else { return nil }
            let util = num(w, "utilization") ?? ((num(w, "usedPercent") ?? 0) / 100.0)
            return UsageAccountWindow(window: str(w, "window") ?? fallbackWindow, utilization: util,
                                      usedPercent: num(w, "usedPercent") ?? (util * 100.0), resetsAt: date(w, "resetsAt"),
                                      ratePerHour: num(w, "ratePerHour"), etaThreshold: date(w, "etaThreshold"), etaFull: date(w, "etaFull"),
                                      alert: str(w, "alert") ?? "none", estimated: bool(w, "estimated") ?? false,
                                      kind: str(w, "kind"), label: str(w, "label"), windowDurationMins: int(w, "windowDurationMins"),
                                      remainingPercent: num(w, "remainingPercent"))
        }

        period = str(j, "period") ?? "day"; since = date(j, "since"); until = date(j, "until")
        let ct = j["combinedTotals"], t = j["totals"] ?? .null
        let primary = (ct != nil && ct != .null) ? ct! : t
        let ptok = toks(primary)
        calls = num(primary, "calls") ?? 0; failures = num(primary, "failures") ?? 0
        failureRate = num(primary, "failureRate") ?? (calls + failures > 0 ? failures / (calls + failures) : 0)
        llmCalls = num(primary, "llmCalls") ?? (num(t, "calls") ?? calls); devStudioTurns = num(primary, "devStudioTurns") ?? 0
        costKrw = costOf(primary); costUsd = num(primary, "costUsd") ?? 0; estKrw = num(primary, "estKrw") ?? 0
        inputTokens = ptok.inp; outputTokens = ptok.out; cacheReadTokens = ptok.cr; cacheWriteTokens = ptok.cw; totalTokens = ptok.tot
        if let chr = num(primary, "cacheHitRate") {
            cacheHitRate = (chr >= 0.9999 && inputTokens > 0 && cacheReadTokens >= inputTokens)
                ? cacheReadTokens / (inputTokens + cacheReadTokens) : chr
        } else {
            cacheHitRate = UsageShared.cacheHitRate(input: inputTokens, cacheRead: cacheReadTokens)
        }
        let b = j["budget"]
        budget = b?.double ?? b?["monthlyKrw"]?.double ?? b?["amount"]?.double

        let points = arr(j, "daily")
        hourly = str(points.first, "date")?.contains("T") ?? false
        daily = points.compactMap { p in
            guard let d = str(p, "date") else { return nil }
            let label: String
            if d.contains("T"), let h = Int(d.split(separator: "T").last?.prefix(2) ?? "") { label = "\(h)시" }
            else if d.count >= 10, let m = Int(d.dropFirst(5).prefix(2)), let day = Int(d.dropFirst(8).prefix(2)) { label = "\(m)/\(day)" }
            else { label = d }
            return UsageSeriesPoint(key: d, label: label, calls: num(p, "calls") ?? 0, failures: num(p, "failures") ?? 0, estKrw: num(p, "estKrw") ?? 0)
        }

        let win = j["windows"]
        todayWindow = parseWindow(win?["today"]); last7dWindow = parseWindow(win?["last7d"]); last30dWindow = parseWindow(win?["last30d"])

        byProvider = arr(j, "byProvider").compactMap { r in
            guard let pid = str(r, "providerId") else { return nil }
            let tk = toks(r)
            return UsageProviderRow(providerId: pid, calls: num(r, "calls") ?? 0, failures: num(r, "failures") ?? 0,
                                    inputTokens: tk.inp, outputTokens: tk.out, cacheReadTokens: tk.cr, cacheWriteTokens: tk.cw,
                                    totalTokens: tk.tot, costKrw: costOf(r), costUsd: num(r, "costUsd") ?? 0,
                                    estKrw: num(r, "estKrw") ?? 0, sources: arr(r, "sources").compactMap(\.string))
        }

        byAccount = arr(j, "byAccount").compactMap { r in
            guard let acct = str(r, "account") else { return nil }
            let tk = toks(r)
            return UsageAccountRow(
                account: acct, vendor: str(r, "vendor") ?? str(r, "providerId") ?? "",
                providerId: str(r, "providerId") ?? str(r, "vendor") ?? "", label: str(r, "label") ?? acct,
                status: str(r, "status"), blocked: str(r, "blocked"), headroom: num(r, "headroom"),
                calls: num(r, "calls") ?? 0, failures: num(r, "failures") ?? 0,
                inputTokens: tk.inp, outputTokens: tk.out, cacheReadTokens: tk.cr, cacheWriteTokens: tk.cw, totalTokens: tk.tot,
                costKrw: costOf(r), costUsd: num(r, "costUsd") ?? 0, estKrw: num(r, "estKrw") ?? 0,
                fiveHour: parseAccountWindow(r["fiveHour"], fallbackWindow: "five_hour"),
                sevenDay: parseAccountWindow(r["sevenDay"], fallbackWindow: "seven_day"),
                mostConstrained: parseAccountWindow(r["mostConstrained"]), lastReadingAt: date(r, "lastReadingAt"),
                budget: r["budget"].flatMap { b in
                    guard let d = num(b, "dailyKrw"), let m = num(b, "monthlyKrw") else { return nil }
                    let ut = num(b, "usedTodayKrw") ?? 0, um = num(b, "usedMonthKrw") ?? 0
                    return UsageAccountBudget(dailyKrw: d, monthlyKrw: m, usedTodayKrw: ut, usedMonthKrw: um,
                                              remainingTodayKrw: num(b, "remainingTodayKrw") ?? max(0, d - ut),
                                              remainingMonthKrw: num(b, "remainingMonthKrw") ?? max(0, m - um),
                                              dailyPct: num(b, "dailyPct") ?? 0, monthlyPct: num(b, "monthlyPct") ?? 0)
                },
                balance: r["balance"].flatMap { b in
                    guard let total = num(b, "amount") ?? num(b, "total") else { return nil }
                    return UsageAccountBalance(currency: str(b, "currency") ?? "USD", total: total,
                                               granted: num(b, "granted"), toppedUp: num(b, "toppedUp"), fetchedAt: date(b, "fetchedAt"))
                },
                balanceError: str(r, "balanceError"),
                usageWindows: r["usageWindows"].flatMap { w in
                    func p(_ k: String) -> UsageAccountPeriod? {
                        w[k].map { UsageAccountPeriod(calls: num($0, "calls") ?? 0, totalTokens: num($0, "totalTokens") ?? 0,
                                                      costUsd: num($0, "costUsd") ?? 0, estKrw: num($0, "estKrw") ?? 0) }
                    }
                    guard let t = p("today"), let w7 = p("last7d"), let w30 = p("last30d") else { return nil }
                    return UsageAccountPeriods(today: t, last7d: w7, last30d: w30)
                },
                plan: str(r, "plan"), planLabel: str(r, "planLabel"),
                windows: arr(r, "windows").compactMap { parseAccountWindow($0) },
                blockInfo: r["blockInfo"].flatMap { b in
                    guard case .object = b, bool(b, "blocked") != false, let reason = str(b, "reason")?.nonEmptyTrimmed else { return nil }
                    return UsageBlockInfo(reason: reason, resetsAt: date(b, "resetsAt"), kind: str(b, "kind"), windowKind: str(b, "windowKind"))
                })
        }

        func makeRow(_ r: JSONValue, id: String, name: String, detail: String? = nil) -> UsageBreakdownRow {
            UsageBreakdownRow(id: id, name: name, detail: detail, calls: num(r, "calls") ?? 0, failures: num(r, "failures") ?? 0,
                              totalTokens: toks(r).tot, cost: costOf(r), est: num(r, "estKrw") ?? 0,
                              subscription: bool(r, "subscription") ?? false, vendor: str(r, "providerId"))
        }
        byModel = arr(j, "byModel").enumerated().map { i, r in
            let model = str(r, "model") ?? str(r, "providerId") ?? "알 수 없음"
            return makeRow(r, id: "m\(i)-\(model)", name: str(r, "label") ?? ModelDisplayName.codex(model) ?? model)
        }
        byPurpose = arr(j, "byPurpose").enumerated().map { i, r in
            let p = str(r, "purpose") ?? "기타", label = str(r, "label") ?? purposeLabel(p)
            return makeRow(r, id: "p\(i)-\(p)", name: label ?? p, detail: label == nil ? nil : p)
        }
        byBot = arr(j, "byBot").enumerated().map { i, r in
            let id = str(r, "botId") ?? "?"
            return makeRow(r, id: "b\(i)-\(id)", name: str(r, "name") ?? id)
        }

        bySession = arr(j, "bySession").compactMap { r in
            guard let sid = str(r, "sessionId") else { return nil }
            let tk = toks(r)
            return UsageSessionRow(sessionId: sid, host: str(r, "host"), title: str(r, "title"), repoName: str(r, "repoName"),
                                   worktree: bool(r, "worktree") ?? false, botId: str(r, "botId"), botName: str(r, "botName"),
                                   taskId: str(r, "taskId"), vendor: str(r, "vendor") ?? str(r, "providerId") ?? "",
                                   model: str(r, "model") ?? "", turns: int(r, "turns") ?? 0, failures: int(r, "failures") ?? 0,
                                   inputTokens: tk.inp, outputTokens: tk.out, cacheReadTokens: tk.cr, cacheWriteTokens: tk.cw,
                                   totalTokens: tk.tot, costUsd: num(r, "costUsd") ?? 0, estKrw: num(r, "estKrw") ?? 0, lastAt: date(r, "lastAt"))
        }

        byTask = arr(j, "byTask").compactMap { r in
            guard let tid = str(r, "taskId") else { return nil }
            let tk = toks(r)
            return UsageTaskRow(taskId: tid, kind: str(r, "kind") ?? "llm_task", title: str(r, "title") ?? tid,
                                botId: str(r, "botId"), botName: str(r, "botName"), calls: num(r, "calls") ?? 0, failures: num(r, "failures") ?? 0,
                                inputTokens: tk.inp, outputTokens: tk.out, totalTokens: tk.tot, costUsd: num(r, "costUsd") ?? 0, estKrw: num(r, "estKrw") ?? 0)
        }

        if let br = j["burnRate"], case .object = br {
            let accts = arr(br, "accounts").compactMap { a -> UsageBurnRateAccount? in
                guard let acct = str(a, "account") else { return nil }
                return UsageBurnRateAccount(account: acct, vendor: str(a, "vendor") ?? str(a, "providerId") ?? "",
                                            window: str(a, "window") ?? "five_hour", usedPercent: num(a, "usedPercent") ?? 0,
                                            ratePerHourPct: num(a, "ratePerHourPct"), projectedThresholdAt: date(a, "projectedThresholdAt"),
                                            projectedFullAt: date(a, "projectedFullAt"), resetsAt: date(a, "resetsAt"),
                                            alert: str(a, "alert") ?? "none", kind: str(a, "kind"), label: str(a, "label"),
                                            windowDurationMins: int(a, "windowDurationMins"), remainingPercent: num(a, "remainingPercent"))
            }
            let bp = br["backpressure"]
            burnRate = UsageBurnRate(tokensPerHour1h: num(br, "tokensPerHour1h") ?? 0, tokensPerHour24h: num(br, "tokensPerHour24h") ?? 0,
                                     estKrwPerHour: num(br, "estKrwPerHour") ?? 0, estKrwPerDay: num(br, "estKrwPerDay") ?? 0,
                                     projectedMonthEstKrw: num(br, "projectedMonthEstKrw") ?? 0, accounts: accts,
                                     backpressureLevel: str(bp, "level") ?? "normal",
                                     backpressureReasons: arr(bp, "reasons").compactMap(\.string),
                                     deferredJobs: arr(bp, "deferredJobs").compactMap(\.string))
        } else { burnRate = nil }

        anomalies = arr(j, "anomalies").compactMap { a in
            guard let id = str(a, "id"), let summary = str(a, "summary") else { return nil }
            return UsageAnomaly(id: id, kind: str(a, "kind") ?? "token_spike", severity: str(a, "severity") ?? "warn",
                                subject: str(a, "subject") ?? "fleet", summary: summary,
                                recommendedAction: str(a, "recommendedAction") ?? "", detectedAt: date(a, "detectedAt"))
        }

        errors = arr(j, "byErrorKind").compactMap { e in str(e, "errorKind").map { ($0, int(e, "count") ?? 0) } }
    }
}

public enum UsageFormat {
    public static func compactTokens(_ v: Double) -> String {
        guard v.isFinite else { return "0" }
        let absV = abs(v)
        if absV >= 1_000_000_000 { return String(format: "%.1fB", v / 1_000_000_000).replacingOccurrences(of: ".0B", with: "B") }
        if absV >= 1_000_000 { return String(format: "%.1fM", v / 1_000_000).replacingOccurrences(of: ".0M", with: "M") }
        if absV >= 10_000 { return "\(Int((v / 1_000).rounded()))k" }
        if absV >= 1_000 { return String(format: "%.1fk", v / 1_000).replacingOccurrences(of: ".0k", with: "k") }
        return Int(v.rounded()).formatted()
    }

    public static func krw(_ v: Double) -> String {
        guard v.isFinite else { return "₩0" }
        let mag = abs(v).rounded()
        return (v < 0 ? "-₩" : "₩") + (mag >= Double(Int.max) ? Int.max : Int(mag)).formatted()
    }

    public static func etaLabel(to target: Date, now: Date = .now) -> String {
        UsageShared.countdown(to: target, now: now, includeHoursWithDays: true).map { "약 \($0) 후" } ?? "곧"
    }

    public static func compactResetCountdown(to target: Date, now: Date = .now) -> String {
        UsageShared.countdown(to: target, now: now, includeHoursWithDays: false) ?? "곧"
    }
}

public struct RateLimitBarItem: Sendable, Hashable, Identifiable {
    public enum Level: String, Sendable, Hashable { case ok, warning, critical }
    public var id: String; public var vendor: Vendor; public var shortName: String; public var label: String
    public var usedPercent: Int; public var windowLabel: String; public var resetsAt: Date?
    public var level: Level; public var isBlocked: Bool; public var isLiveReading: Bool

    public func resetCompact(now: Date = .now) -> String? {
        guard let resetsAt, resetsAt > now else { return nil }
        return UsageFormat.compactResetCountdown(to: resetsAt, now: now)
    }
}

public struct UsageStatusBarSnapshot: Sendable, Hashable {
    public var items: [RateLimitBarItem]; public var todayTokens: Double; public var todayEstKrw: Double
    public var anomalyCount: Int; public var backpressureLevel: String?

    public var tightest: RateLimitBarItem? { items.first }
    public func preferred(for vendor: Vendor) -> RateLimitBarItem? {
        let norm: Vendor = vendor == .gemini ? .agy : vendor
        return items.first { ($0.vendor == .gemini ? .agy : $0.vendor) == norm } ?? tightest
    }
    public var hasLimitWarning: Bool { items.contains { $0.level != .ok } || backpressureLevel == "tight" || backpressureLevel == "critical" }
    public var hasWarning: Bool { hasLimitWarning || anomalyCount > 0 }
    public var hasCritical: Bool { items.contains { $0.level == .critical } || backpressureLevel == "critical" }

    public static func build(report: UsageReport?, liveReadings: [String: DevLiveRateLimitReading] = [:], now: Date = .now) -> UsageStatusBarSnapshot {
        var byKey: [String: RateLimitBarItem] = [:], shortLabelByKey: [String: String] = [:], longLabelByKey: [String: String] = [:]
        var reportAt: [String: Date] = [:], vendorKeys: [Vendor: [String]] = [:]

        for acct in report?.byAccount ?? [] {
            let compositeKey = "\(acct.resolvedVendor.rawValue):\(acct.account)"
            if let prevAt = reportAt[compositeKey], prevAt > (acct.lastReadingAt ?? .distantPast) { continue }
            let allWins = [acct.mostConstrained, acct.fiveHour, acct.sevenDay].compactMap { $0 } + acct.windows
            let anyExpired = allWins.contains { $0.resetsAt.map { $0 <= now } ?? false }
            let activeWins = allWins.filter { $0.resetsAt.map { $0 > now } ?? true }
            let win = activeWins.max { a, b in
                let ab = a.alert == "blocked", bb = b.alert == "blocked"
                return ab != bb ? !ab : a.safeUsedPercent < b.safeUsedPercent
            }
            let isWinBlock = UsageShared.isWindowBlockKind(acct.blockInfo?.kind)
            let blocked: Bool = {
                if activeWins.contains(where: { $0.alert == "blocked" }) { return true }
                guard acct.isBlocked else { return false }
                if activeWins.contains(where: { $0.alert == "blocked" || $0.safeUsedPercent >= 100 }) { return true }
                if let info = acct.blockInfo {
                    if let r = info.resetsAt { return r > now ? true : !isWinBlock }
                    if let target = info.windowKind, !target.isEmpty {
                        let matching = allWins.filter { UsageShared.matchesWindowKey($0, target) }
                        if !matching.isEmpty { return matching.allSatisfy { $0.resetsAt.map { $0 <= now } ?? false } ? !isWinBlock : true }
                    }
                }
                if let b = acct.blocked?.lowercased(), !b.isEmpty {
                    let matching = allWins.filter { UsageShared.matchesWindowKey($0, b) }
                    if !matching.isEmpty { return !matching.allSatisfy { $0.resetsAt.map { $0 <= now } ?? false } }
                    if ["five_hour", "5h", "seven_day", "7d", "30d"].contains(b) { return true }
                }
                let expBlocked = allWins.contains { ($0.resetsAt.map { $0 <= now } ?? false) && ($0.alert == "blocked" || $0.safeUsedPercent >= 100) }
                return !(isWinBlock && (expBlocked || (anyExpired && activeWins.isEmpty)))
            }()
            let pct = blocked ? 100 : Int((win?.safeUsedPercent ?? (anyExpired ? 0 : acct.peakPercent)).rounded())
            let level: RateLimitBarItem.Level = blocked || pct >= 95 ? .critical : (pct >= 80 || win?.isAtRisk == true) ? .warning : .ok
            let winLabel = win?.windowLabel ?? acct.mostConstrained?.windowLabel ?? acct.fiveHour?.windowLabel ?? acct.sevenDay?.windowLabel ?? acct.windows.first?.windowLabel ?? "5시간"
            byKey[compositeKey] = RateLimitBarItem(id: compositeKey, vendor: acct.resolvedVendor, shortName: Self.shortLabel(vendor: acct.resolvedVendor, account: acct.account),
                                                   label: acct.label, usedPercent: pct, windowLabel: winLabel, resetsAt: win?.resetsAt,
                                                   level: level, isBlocked: blocked, isLiveReading: false)
            if let t = acct.lastReadingAt { reportAt[compositeKey] = t }
            if let f = acct.fiveHour { shortLabelByKey[compositeKey] = f.windowLabel }
            if let l = acct.sevenDay ?? acct.windows.first(where: { ($0.windowDurationMins ?? 0) > 1440 }) { longLabelByKey[compositeKey] = l.windowLabel }
            if vendorKeys[acct.resolvedVendor]?.contains(compositeKey) != true { vendorKeys[acct.resolvedVendor, default: []].append(compositeKey) }
        }

        var appliedAt = reportAt
        for (_, r) in UsageShared.sortedLiveReadings(liveReadings) {
            if let anchor = r.at ?? r.receivedAt, now.timeIntervalSince(anchor) > UsageChipsSnapshot.liveReadingMaxAgeSeconds { continue }
            let wins = UsageShared.activeWindows(from: r, now: now)
            if wins.allExpired { continue }
            let known = vendorKeys[r.vendor] ?? [], vprefix = "\(r.vendor.rawValue):"
            let rawAcct = r.account?.trimmed ?? "", stripped = rawAcct.split(separator: "/").last.map(String.init) ?? ""
            let key: String
            if let hit = known.first(where: { $0.lowercased() == (vprefix + rawAcct).lowercased() })
                ?? known.first(where: { !stripped.isEmpty && $0.lowercased() == (vprefix + stripped).lowercased() }) { key = hit }
            else if known.count == 1, let single = known.first { key = single }
            else if known.isEmpty { key = vprefix + stripped; vendorKeys[r.vendor, default: []].append(key) }
            else { continue }
            if let prevAt = appliedAt[key], prevAt > (r.at ?? .distantPast) { continue }

            let existing = byKey[key]
            let fivePct = wins.five.map { Int(UsageShared.clampPct($0.usedPercent).rounded()) }
            let sevenPct = wins.seven.map { Int(UsageShared.clampPct($0.usedPercent).rounded()) }
            let blocked = UsageShared.isBlockedStatus(r.status)
            let (chosenPct, chosenReset, chosenLabel): (Int, Date?, String) = {
                guard fivePct != nil || sevenPct != nil else {
                    return (blocked ? 100 : (existing?.usedPercent ?? 0), existing?.resetsAt, existing?.windowLabel ?? "5시간")
                }
                let useSeven = (sevenPct ?? -1) > (fivePct ?? -1)
                let rawPct = max(0, min(100, useSeven ? (sevenPct ?? 0) : (fivePct ?? 0)))
                return (blocked ? 100 : rawPct, useSeven ? wins.seven?.resetsAtDate : wins.five?.resetsAtDate,
                        useSeven ? (longLabelByKey[key] ?? "주간") : (shortLabelByKey[key] ?? "5시간"))
            }()
            let level: RateLimitBarItem.Level = blocked || chosenPct >= 95 ? .critical : chosenPct >= 80 ? .warning : .ok
            byKey[key] = RateLimitBarItem(id: key, vendor: r.vendor, shortName: existing?.shortName ?? Self.shortLabel(vendor: r.vendor, account: r.account),
                                          label: existing?.label ?? r.account ?? r.vendor.label, usedPercent: chosenPct, windowLabel: chosenLabel,
                                          resetsAt: chosenReset ?? (existing?.windowLabel == chosenLabel ? existing?.resetsAt : nil),
                                          level: level, isBlocked: blocked, isLiveReading: true)
            if let at = r.at { appliedAt[key] = max(appliedAt[key] ?? .distantPast, at) }
        }

        let sorted = byKey.values.sorted {
            if $0.isBlocked != $1.isBlocked { return $0.isBlocked }
            return $0.usedPercent != $1.usedPercent ? $0.usedPercent > $1.usedPercent : $0.id < $1.id
        }
        return UsageStatusBarSnapshot(items: sorted, todayTokens: report?.todayWindow?.totalTokens ?? report?.totalTokens ?? 0,
                                      todayEstKrw: report?.todayWindow?.estKrw ?? report?.estKrw ?? 0,
                                      anomalyCount: report?.anomalies.count ?? 0, backpressureLevel: report?.burnRate?.backpressureLevel)
    }

    private static func shortLabel(vendor: Vendor, account: String?) -> String {
        if let acct = account, acct.hasPrefix("claude-") {
            let suffix = String(acct.dropFirst(7))
            return suffix.isEmpty ? "Claude" : "Claude(\(suffix))"
        }
        return vendor == .agy ? "agy" : vendor.label
    }
}

public enum LiveActivityRateLimit {
    public static func quantize(_ item: RateLimitBarItem?) -> (pct: Int?, vendor: String?) {
        guard let rl = item else { return (nil, nil) }
        if rl.isBlocked { return (100, rl.shortName) }
        if rl.usedPercent >= 95 { return (rl.usedPercent, rl.shortName) }
        return rl.usedPercent >= 60 ? ((rl.usedPercent / 5) * 5, rl.shortName) : (nil, nil)
    }
}
