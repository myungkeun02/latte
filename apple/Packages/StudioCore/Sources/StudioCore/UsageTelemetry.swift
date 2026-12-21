import Foundation

/// Unified token, cost, subscription rate-limit, burn-rate, and anomaly telemetry (`GET views/usage`, `GET views/spending`, Phase 2).
/// Lenient parser built over `JSONValue`: decodes full Phase 2 telemetry and degrades cleanly on v1 servers.
public struct UsageWindowTotals: Sendable, Hashable {
    public var since: Date?
    public var calls: Double
    public var failures: Double
    public var llmCalls: Double
    public var devStudioTurns: Double
    public var inputTokens: Double
    public var outputTokens: Double
    public var cacheReadTokens: Double
    public var cacheWriteTokens: Double
    public var totalTokens: Double
    public var costKrw: Double
    public var costUsd: Double
    public var estKrw: Double

    public var failureRate: Double {
        let denom = calls + failures
        return denom > 0 ? failures / denom : 0
    }
    public var cacheHitRate: Double? {
        guard cacheReadTokens > 0 else { return nil }
        let denom = inputTokens + cacheReadTokens
        return denom > 0 ? cacheReadTokens / denom : nil
    }
}

public struct UsageProviderRow: Sendable, Hashable, Identifiable {
    public var providerId: String
    public var calls: Double
    public var failures: Double
    public var inputTokens: Double
    public var outputTokens: Double
    public var cacheReadTokens: Double
    public var cacheWriteTokens: Double
    public var totalTokens: Double
    public var costKrw: Double
    public var costUsd: Double
    public var estKrw: Double
    public var sources: [String]
    public var id: String { providerId }

    public var label: String {
        let key = providerId.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if key == "opencode-go" { return "OpenCode Go" }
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
    public var vendor: Vendor? {
        Vendor.from(providerId: providerId)
    }
    public var cacheHitRate: Double? {
        guard cacheReadTokens > 0 else { return nil }
        let denom = inputTokens + cacheReadTokens
        return denom > 0 ? cacheReadTokens / denom : nil
    }
}

public struct UsageAccountWindow: Sendable, Hashable {
    /// "five_hour" | "seven_day" | nil
    public var window: String?
    public var utilization: Double
    public var usedPercent: Double
    public var resetsAt: Date?
    public var ratePerHour: Double?
    public var etaThreshold: Date?
    public var etaFull: Date?
    /// none | approaching | over | blocked
    public var alert: String
    /// True when derived from counted local usage rather than a live provider quota API reading.
    public var estimated: Bool = false
    /// Server window kind (`5h` | `7d` | `30d` | `${N}h` …). Nil on older servers.
    public var kind: String? = nil
    /// Server Korean label derived from `windowDurationMins` (`5시간` | `주간` | `30일`). Nil on older servers.
    public var label: String? = nil
    /// Actual window length in minutes (300 / 10080 / 43200). Nil on older servers.
    public var windowDurationMins: Int? = nil
    /// Server remaining % (= 100 − usedPercent). Nil on older servers.
    public var remainingPercent: Double? = nil

    public init(
        window: String? = nil,
        utilization: Double,
        usedPercent: Double,
        resetsAt: Date? = nil,
        ratePerHour: Double? = nil,
        etaThreshold: Date? = nil,
        etaFull: Date? = nil,
        alert: String = "none",
        estimated: Bool = false,
        kind: String? = nil,
        label: String? = nil,
        windowDurationMins: Int? = nil,
        remainingPercent: Double? = nil
    ) {
        self.kind = kind
        self.label = label
        self.windowDurationMins = windowDurationMins
        self.remainingPercent = remainingPercent
        self.window = window
        self.utilization = utilization
        self.usedPercent = usedPercent
        self.resetsAt = resetsAt
        self.ratePerHour = ratePerHour
        self.etaThreshold = etaThreshold
        self.etaFull = etaFull
        self.alert = alert
        self.estimated = estimated
    }

    public var windowLabel: String {
        if let label = label?.trimmingCharacters(in: .whitespacesAndNewlines), !label.isEmpty { return label }
        if let mins = windowDurationMins, let derived = UsageChipsFormat.windowLabel(durationMins: mins) { return derived }
        switch kind ?? window {
        case "five_hour", "5h": return "5시간"
        case "seven_day", "7d": return "주간"
        case "30d": return "30일"
        default: return kind ?? window ?? "윈도우"
        }
    }

    /// Clamped finite used % (0…100) safe for integer rounding and progress bars.
    public var safeUsedPercent: Double {
        usedPercent.isFinite ? min(100, max(0, usedPercent)) : 0
    }
    public var roundedPercent: Int { Int(safeUsedPercent.rounded()) }

    /// Remaining % (0…100), preferring the server value.
    public var remaining: Double {
        if let r = remainingPercent, r.isFinite { return min(100, max(0, r)) }
        return max(0, 100 - safeUsedPercent)
    }

    /// "5시간 창 72% 남음 · 18:40에 초기화" / "30일 한도 100% 소진 · 1/7 17:09 초기화".
    public func limitLine(now: Date = .now, calendar: Calendar = .current) -> String {
        UsageChipsFormat.limitLine(label: windowLabel, usedPercent: usedPercent, resetsAt: resetsAt,
                                   estimated: estimated, now: now, calendar: calendar)
    }
    public var isAtRisk: Bool { alert == "approaching" || alert == "over" || alert == "blocked" || usedPercent >= 80 }
}

public struct UsageAccountRow: Sendable, Hashable, Identifiable {
    public var account: String
    public var vendor: String
    public var providerId: String
    public var label: String
    public var status: String?
    public var blocked: String?
    public var headroom: Double?
    public var calls: Double
    public var failures: Double
    public var inputTokens: Double
    public var outputTokens: Double
    public var cacheReadTokens: Double
    public var cacheWriteTokens: Double
    public var totalTokens: Double
    public var costKrw: Double
    public var costUsd: Double
    public var estKrw: Double
    public var fiveHour: UsageAccountWindow?
    public var sevenDay: UsageAccountWindow?
    public var mostConstrained: UsageAccountWindow?
    public var lastReadingAt: Date?
    /// Pay-per-token API budget (DeepSeek, Kimi): caps, used and remaining in KRW.
    public var budget: UsageAccountBudget? = nil
    /// Prepaid provider balance (DeepSeek), fetched on the hub.
    public var balance: UsageAccountBalance? = nil
    /// Short Korean reason when the balance could not be read.
    public var balanceError: String? = nil
    /// Today / 7d / 30d spend (OpenCode).
    public var usageWindows: UsageAccountPeriods? = nil
    public var plan: String? = nil
    /// Exact plan label from the server ("Max 20x", "Pro", "API", or "플랜 확인 안 됨"). Nil on older servers.
    public var planLabel: String? = nil
    /// Every quota window reported by the server (`windows[]`), labelled from `windowDurationMins`. Empty on older servers.
    public var windows: [UsageAccountWindow] = []
    /// Specific block reason (only when blocked). Nil on older servers or when not blocked.
    public var blockInfo: UsageBlockInfo? = nil
    public var id: String { account }

    /// Plan text for display: server label, else "플랜 확인 안 됨".
    public var planDisplay: String { UsageBlockInfo.planDisplay(planLabel) }
    /// True when the plan could not be read (nil, empty, or the server's "플랜 확인 안 됨").
    public var isPlanUnknown: Bool { UsageBlockInfo.isUnknownPlan(planLabel) }

    /// Windows to render: server `windows[]` when present, else legacy 5h/7d slots.
    public var displayWindows: [UsageAccountWindow] {
        if !windows.isEmpty { return windows }
        return [fiveHour, sevenDay].compactMap { $0 }
    }

    /// Specific Korean block reason with reset ("30일 한도 100% 소진 · 1/7 17:09 초기화"); nil when not blocked.
    public func blockReasonLine(now: Date = .now, calendar: Calendar = .current) -> String? {
        guard isBlocked else { return nil }
        if let info = blockInfo, !info.reason.isEmpty {
            return UsageChipsFormat.appendReset(info.reason, resetsAt: info.resetsAt, now: now, calendar: calendar)
        }
        let exhausted = displayWindows.filter { $0.alert == "blocked" || $0.usedPercent >= 100 }
            .max { $0.usedPercent < $1.usedPercent }
        if let w = exhausted { return w.limitLine(now: now, calendar: calendar) }
        return UsageBlockInfo.legacyReason(blocked)
    }

    public var matchedVendor: Vendor? {
        Vendor.from(providerId: vendor)
            ?? Vendor.from(modelName: vendor)
            ?? Vendor.from(providerId: providerId)
            ?? Vendor.from(modelName: providerId)
            ?? Vendor.from(modelName: account)
    }
    public var resolvedVendor: Vendor { matchedVendor ?? .claude }
    public var isBlocked: Bool { blocked != nil || blockInfo != nil || mostConstrained?.alert == "blocked" }
    public var peakPercent: Double {
        let candidates = ([fiveHour, sevenDay, mostConstrained].compactMap { $0 } + windows)
            .map(\.safeUsedPercent)
        return candidates.max() ?? 0
    }
}

public struct UsageAccountBudget: Sendable, Hashable {
    public var dailyKrw: Double
    public var monthlyKrw: Double
    public var usedTodayKrw: Double
    public var usedMonthKrw: Double
    public var remainingTodayKrw: Double
    public var remainingMonthKrw: Double
    public var dailyPct: Double
    public var monthlyPct: Double
    public init(dailyKrw: Double, monthlyKrw: Double, usedTodayKrw: Double, usedMonthKrw: Double,
                remainingTodayKrw: Double, remainingMonthKrw: Double, dailyPct: Double, monthlyPct: Double) {
        self.dailyKrw = dailyKrw; self.monthlyKrw = monthlyKrw
        self.usedTodayKrw = usedTodayKrw; self.usedMonthKrw = usedMonthKrw
        self.remainingTodayKrw = remainingTodayKrw; self.remainingMonthKrw = remainingMonthKrw
        self.dailyPct = dailyPct; self.monthlyPct = monthlyPct
    }
}

/// Specific block reason (`byAccount[].blockInfo`), present only when the account is blocked.
public struct UsageBlockInfo: Sendable, Hashable {
    public var reason: String
    public var resetsAt: Date?
    /// window_exhausted | window_threshold | budget | balance | auth | spend_control | rate_limit
    public var kind: String?
    public var windowKind: String?
    public init(reason: String, resetsAt: Date? = nil, kind: String? = nil, windowKind: String? = nil) {
        self.reason = reason; self.resetsAt = resetsAt; self.kind = kind; self.windowKind = windowKind
    }

    public static let unknownPlanLabel = "플랜 확인 안 됨"

    public static func isUnknownPlan(_ label: String?) -> Bool {
        planDisplay(label) == unknownPlanLabel
    }

    public static func planDisplay(_ label: String?) -> String {
        guard let t = label?.trimmingCharacters(in: .whitespacesAndNewlines), !t.isEmpty else { return unknownPlanLabel }
        return t
    }

    /// Readable fallback for the legacy `blocked` string when the server sends no `blockInfo`.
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
    public var currency: String
    public var total: Double
    public var granted: Double?
    public var toppedUp: Double?
    public var fetchedAt: Date?
    public init(currency: String, total: Double, granted: Double?, toppedUp: Double?, fetchedAt: Date?) {
        self.currency = currency; self.total = total; self.granted = granted; self.toppedUp = toppedUp; self.fetchedAt = fetchedAt
    }
    /// "$12.34" / "¥80.00" / "₩1,200".
    public var totalLabel: String { Self.money(total, currency) }
    /// "잔액 $61.46".
    public var remainingLabel: String { "잔액 \(totalLabel)" }
    public static func money(_ v: Double, _ currency: String) -> String {
        let safe = v.isFinite ? v : 0
        switch currency.uppercased() {
        case "USD": return String(format: "$%.2f", safe)
        case "CNY": return String(format: "¥%.2f", safe)
        case "KRW": return UsageFormat.krw(safe)
        default: return String(format: "%.2f %@", safe, currency)
        }
    }
}

public struct UsageAccountPeriod: Sendable, Hashable {
    public var calls: Double
    public var totalTokens: Double
    public var costUsd: Double
    public var estKrw: Double
    public init(calls: Double, totalTokens: Double, costUsd: Double, estKrw: Double) {
        self.calls = calls; self.totalTokens = totalTokens; self.costUsd = costUsd; self.estKrw = estKrw
    }
}

public struct UsageAccountPeriods: Sendable, Hashable {
    public var today: UsageAccountPeriod
    public var last7d: UsageAccountPeriod
    public var last30d: UsageAccountPeriod
    public init(today: UsageAccountPeriod, last7d: UsageAccountPeriod, last30d: UsageAccountPeriod) {
        self.today = today; self.last7d = last7d; self.last30d = last30d
    }
}

public struct UsageSessionRow: Sendable, Hashable, Identifiable {
    public var sessionId: String
    public var host: String?
    public var title: String?
    public var repoName: String?
    public var worktree: Bool
    public var botId: String?
    public var botName: String?
    public var taskId: String?
    public var vendor: String
    public var model: String
    public var turns: Int
    public var failures: Int
    public var inputTokens: Double
    public var outputTokens: Double
    public var cacheReadTokens: Double
    public var cacheWriteTokens: Double
    public var totalTokens: Double
    public var costUsd: Double
    public var estKrw: Double
    public var lastAt: Date?
    public var id: String { sessionId }

    /// Matched vendor when known; nil for unrecognized custom providers so UI can show a neutral icon.
    public var matchedVendor: Vendor? { Vendor.from(providerId: vendor) ?? Vendor.from(modelName: vendor) ?? Vendor.from(modelName: model) }
    public var resolvedVendor: Vendor { matchedVendor ?? .claude }
    public var displayTitle: String {
        if let t = title, !t.isEmpty { return t }
        if let r = repoName, !r.isEmpty { return r }
        return sessionId
    }
    /// Short badge text for session rows, e.g. "134k · ₩574" or "42k tok".
    public var compactBadge: String {
        let tok = UsageFormat.compactTokens(totalTokens)
        if estKrw >= 100 { return "\(tok) · \(UsageFormat.krw(estKrw))" }
        return "\(tok) tok"
    }
}

public struct UsageTaskRow: Sendable, Hashable, Identifiable {
    public var taskId: String
    /// bot_work | llm_task | llm_purpose
    public var kind: String
    public var title: String
    public var botId: String?
    public var botName: String?
    public var calls: Double
    public var failures: Double
    public var inputTokens: Double
    public var outputTokens: Double
    public var totalTokens: Double
    public var costUsd: Double
    public var estKrw: Double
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
    public var account: String
    public var vendor: String
    public var window: String
    public var usedPercent: Double
    public var ratePerHourPct: Double?
    public var projectedThresholdAt: Date?
    public var projectedFullAt: Date?
    public var resetsAt: Date?
    public var alert: String
    /// Server window kind / label / length (ax-devstudio usage-limits contract). Nil on older servers.
    public var kind: String? = nil
    public var label: String? = nil
    public var windowDurationMins: Int? = nil
    public var remainingPercent: Double? = nil
    public var id: String { "\(account):\(window)" }
    public var resolvedVendor: Vendor? {
        Vendor.from(providerId: vendor) ?? Vendor.from(modelName: vendor) ?? Vendor.from(modelName: account)
    }

    /// Server label → derived from `windowDurationMins` → kind/window fallback (never a hard-coded 7일).
    public var windowLabel: String {
        if let label = label?.trimmingCharacters(in: .whitespacesAndNewlines), !label.isEmpty { return label }
        if let mins = windowDurationMins, let derived = UsageChipsFormat.windowLabel(durationMins: mins) { return derived }
        switch kind ?? window {
        case "five_hour", "5h": return "5시간"
        case "seven_day", "7d": return "주간"
        case "30d": return "30일"
        default: return kind ?? "5시간"
        }
    }
}

public struct UsageBurnRate: Sendable, Hashable {
    public var tokensPerHour1h: Double
    public var tokensPerHour24h: Double
    public var estKrwPerHour: Double
    public var estKrwPerDay: Double
    public var projectedMonthEstKrw: Double
    public var accounts: [UsageBurnRateAccount]
    /// normal | tight | critical
    public var backpressureLevel: String
    public var backpressureReasons: [String]
    public var deferredJobs: [String]

    public var backpressureLabel: String {
        switch backpressureLevel {
        case "critical": "긴급 제한"
        case "tight": "여유 적음"
        default: "정상"
        }
    }
}

public struct UsageAnomaly: Sendable, Hashable, Identifiable {
    public var id: String
    /// token_spike | runaway_loop | failure_storm | limit_imminent
    public var kind: String
    /// warn | critical
    public var severity: String
    public var subject: String
    public var summary: String
    public var recommendedAction: String
    public var detectedAt: Date?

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
    public var id: String
    public var name: String
    public var detail: String?
    public var calls: Double
    public var failures: Double
    public var totalTokens: Double
    public var cost: Double
    public var est: Double
    public var subscription: Bool
    public var vendor: String?
}

public struct UsageSeriesPoint: Sendable, Hashable, Identifiable {
    public var key: String
    public var label: String
    public var calls: Double
    public var failures: Double
    public var estKrw: Double
    public var id: String { key }
}

/// Complete parsed `GET views/usage` payload (v1 + Phase 2 unified telemetry).
public struct UsageReport: Sendable, Hashable {
    public var period: String
    public var since: Date?
    public var until: Date?
    public var calls: Double
    public var failures: Double
    public var failureRate: Double
    public var llmCalls: Double
    public var devStudioTurns: Double
    public var costKrw: Double
    public var costUsd: Double
    public var estKrw: Double
    public var inputTokens: Double
    public var outputTokens: Double
    public var cacheReadTokens: Double
    public var cacheWriteTokens: Double
    public var totalTokens: Double
    public var cacheHitRate: Double?
    public var budget: Double?
    public var hourly: Bool
    public var daily: [UsageSeriesPoint]
    public var todayWindow: UsageWindowTotals?
    public var last7dWindow: UsageWindowTotals?
    public var last30dWindow: UsageWindowTotals?
    public var byProvider: [UsageProviderRow]
    public var byAccount: [UsageAccountRow]
    public var byModel: [UsageBreakdownRow]
    public var byPurpose: [UsageBreakdownRow]
    public var byBot: [UsageBreakdownRow]
    public var bySession: [UsageSessionRow]
    public var byTask: [UsageTaskRow]
    public var burnRate: UsageBurnRate?
    public var anomalies: [UsageAnomaly]
    public var errors: [(kind: String, count: Int)]

    public static func == (lhs: UsageReport, rhs: UsageReport) -> Bool {
        lhs.period == rhs.period
            && lhs.since == rhs.since
            && lhs.until == rhs.until
            && lhs.calls == rhs.calls
            && lhs.failures == rhs.failures
            && lhs.failureRate == rhs.failureRate
            && lhs.llmCalls == rhs.llmCalls
            && lhs.devStudioTurns == rhs.devStudioTurns
            && lhs.costKrw == rhs.costKrw
            && lhs.costUsd == rhs.costUsd
            && lhs.estKrw == rhs.estKrw
            && lhs.inputTokens == rhs.inputTokens
            && lhs.outputTokens == rhs.outputTokens
            && lhs.cacheReadTokens == rhs.cacheReadTokens
            && lhs.cacheWriteTokens == rhs.cacheWriteTokens
            && lhs.totalTokens == rhs.totalTokens
            && lhs.cacheHitRate == rhs.cacheHitRate
            && lhs.budget == rhs.budget
            && lhs.hourly == rhs.hourly
            && lhs.daily == rhs.daily
            && lhs.todayWindow == rhs.todayWindow
            && lhs.last7dWindow == rhs.last7dWindow
            && lhs.last30dWindow == rhs.last30dWindow
            && lhs.byProvider == rhs.byProvider
            && lhs.byAccount == rhs.byAccount
            && lhs.byModel == rhs.byModel
            && lhs.byPurpose == rhs.byPurpose
            && lhs.byBot == rhs.byBot
            && lhs.bySession == rhs.bySession
            && lhs.byTask == rhs.byTask
            && lhs.burnRate == rhs.burnRate
            && lhs.anomalies == rhs.anomalies
            && lhs.errors.count == rhs.errors.count
            && zip(lhs.errors, rhs.errors).allSatisfy { $0.kind == $1.kind && $0.count == $1.count }
    }
    public func hash(into hasher: inout Hasher) {
        hasher.combine(period)
        hasher.combine(since)
        hasher.combine(until)
        hasher.combine(calls)
        hasher.combine(failures)
        hasher.combine(failureRate)
        hasher.combine(llmCalls)
        hasher.combine(devStudioTurns)
        hasher.combine(costKrw)
        hasher.combine(costUsd)
        hasher.combine(estKrw)
        hasher.combine(inputTokens)
        hasher.combine(outputTokens)
        hasher.combine(cacheReadTokens)
        hasher.combine(cacheWriteTokens)
        hasher.combine(totalTokens)
        hasher.combine(cacheHitRate)
        hasher.combine(budget)
        hasher.combine(hourly)
        hasher.combine(daily)
        hasher.combine(todayWindow)
        hasher.combine(last7dWindow)
        hasher.combine(last30dWindow)
        hasher.combine(byProvider)
        hasher.combine(byAccount)
        hasher.combine(byModel)
        hasher.combine(byPurpose)
        hasher.combine(byBot)
        hasher.combine(bySession)
        hasher.combine(byTask)
        hasher.combine(burnRate)
        hasher.combine(anomalies)
        hasher.combine(errors.count)
        for e in errors {
            hasher.combine(e.kind)
            hasher.combine(e.count)
        }
    }

    public var isEmpty: Bool {
        calls == 0 && totalTokens == 0 && byModel.isEmpty && byProvider.isEmpty && bySession.isEmpty && byAccount.isEmpty
    }

    /// Lookup map for per-session usage badges on the Dev tab.
    public var sessionMap: [String: UsageSessionRow] {
        Dictionary(bySession.map { ($0.sessionId, $0) }, uniquingKeysWith: { a, _ in a })
    }

    public init(_ j: JSONValue, purposeLabel: (String) -> String? = { _ in nil }) {
        func str(_ v: JSONValue?, _ k: String) -> String? { v?[k]?.string.flatMap { $0.isEmpty ? nil : $0 } }
        func num(_ v: JSONValue?, _ k: String) -> Double? { v?[k]?.double }
        func int(_ v: JSONValue?, _ k: String) -> Int? { v?[k]?.int }
        func bool(_ v: JSONValue?, _ k: String) -> Bool? { v?[k]?.bool }
        func arr(_ v: JSONValue?, _ k: String) -> [JSONValue] { v?[k]?.array ?? [] }
        func date(_ v: JSONValue?, _ k: String) -> Date? { str(v, k).flatMap(AXJSON.parseDate) }
        func costOf(_ r: JSONValue) -> Double { num(r, "costKrw") ?? (num(r, "costUsd") ?? 0) * 1400 }

        func parseWindow(_ w: JSONValue?) -> UsageWindowTotals? {
            guard let w, case .object = w else { return nil }
            let inp = num(w, "inputTokens") ?? 0
            let out = num(w, "outputTokens") ?? 0
            return UsageWindowTotals(
                since: date(w, "since"),
                calls: num(w, "calls") ?? 0,
                failures: num(w, "failures") ?? 0,
                llmCalls: num(w, "llmCalls") ?? 0,
                devStudioTurns: num(w, "devStudioTurns") ?? 0,
                inputTokens: inp,
                outputTokens: out,
                cacheReadTokens: num(w, "cacheReadTokens") ?? 0,
                cacheWriteTokens: num(w, "cacheWriteTokens") ?? 0,
                totalTokens: num(w, "totalTokens") ?? (inp + out),
                costKrw: costOf(w),
                costUsd: num(w, "costUsd") ?? 0,
                estKrw: num(w, "estKrw") ?? 0
            )
        }

        func parseAccountWindow(_ w: JSONValue?, fallbackWindow: String? = nil) -> UsageAccountWindow? {
            guard let w, case .object = w else { return nil }
            let util = num(w, "utilization") ?? ((num(w, "usedPercent") ?? 0) / 100.0)
            let pct = num(w, "usedPercent") ?? (util * 100.0)
            return UsageAccountWindow(
                window: str(w, "window") ?? fallbackWindow,
                utilization: util,
                usedPercent: pct,
                resetsAt: date(w, "resetsAt"),
                ratePerHour: num(w, "ratePerHour"),
                etaThreshold: date(w, "etaThreshold"),
                etaFull: date(w, "etaFull"),
                alert: str(w, "alert") ?? "none",
                estimated: bool(w, "estimated") ?? false,
                kind: str(w, "kind"),
                label: str(w, "label"),
                windowDurationMins: int(w, "windowDurationMins"),
                remainingPercent: num(w, "remainingPercent")
            )
        }

        func parseSession(_ r: JSONValue) -> UsageSessionRow? {
            guard let sid = str(r, "sessionId") else { return nil }
            let inp = num(r, "inputTokens") ?? 0
            let out = num(r, "outputTokens") ?? 0
            return UsageSessionRow(
                sessionId: sid,
                host: str(r, "host"),
                title: str(r, "title"),
                repoName: str(r, "repoName"),
                worktree: bool(r, "worktree") ?? false,
                botId: str(r, "botId"),
                botName: str(r, "botName"),
                taskId: str(r, "taskId"),
                vendor: str(r, "vendor") ?? str(r, "providerId") ?? "",
                model: str(r, "model") ?? "",
                turns: int(r, "turns") ?? 0,
                failures: int(r, "failures") ?? 0,
                inputTokens: inp,
                outputTokens: out,
                cacheReadTokens: num(r, "cacheReadTokens") ?? 0,
                cacheWriteTokens: num(r, "cacheWriteTokens") ?? 0,
                totalTokens: num(r, "totalTokens") ?? (inp + out),
                costUsd: num(r, "costUsd") ?? 0,
                estKrw: num(r, "estKrw") ?? 0,
                lastAt: date(r, "lastAt")
            )
        }

        period = str(j, "period") ?? "day"
        since = date(j, "since")
        until = date(j, "until")

        // Prefer Phase 2 `combinedTotals` (llm_calls + Dev Studio), falling back to legacy `totals`.
        let ct = j["combinedTotals"]
        let t = j["totals"] ?? .null
        let primary = (ct != nil && ct != .null) ? ct! : t
        calls = num(primary, "calls") ?? 0
        failures = num(primary, "failures") ?? 0
        failureRate = num(primary, "failureRate") ?? (calls + failures > 0 ? failures / (calls + failures) : 0)
        llmCalls = num(primary, "llmCalls") ?? (num(t, "calls") ?? calls)
        devStudioTurns = num(primary, "devStudioTurns") ?? 0
        costKrw = costOf(primary)
        costUsd = num(primary, "costUsd") ?? 0
        estKrw = num(primary, "estKrw") ?? 0
        inputTokens = num(primary, "inputTokens") ?? 0
        outputTokens = num(primary, "outputTokens") ?? 0
        cacheReadTokens = num(primary, "cacheReadTokens") ?? 0
        cacheWriteTokens = num(primary, "cacheWriteTokens") ?? 0
        totalTokens = num(primary, "totalTokens") ?? (inputTokens + outputTokens)
        if let chr = num(primary, "cacheHitRate") {
            // Guard against older servers clamping cacheRead / uncachedInput to 1.0 when cacheRead >= input.
            if chr >= 0.9999 && inputTokens > 0 && cacheReadTokens >= inputTokens {
                cacheHitRate = cacheReadTokens / (inputTokens + cacheReadTokens)
            } else {
                cacheHitRate = chr
            }
        } else if cacheReadTokens > 0, inputTokens + cacheReadTokens > 0 {
            cacheHitRate = cacheReadTokens / (inputTokens + cacheReadTokens)
        } else {
            cacheHitRate = nil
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
        todayWindow = parseWindow(win?["today"])
        last7dWindow = parseWindow(win?["last7d"])
        last30dWindow = parseWindow(win?["last30d"])

        byProvider = arr(j, "byProvider").compactMap { r in
            guard let pid = str(r, "providerId") else { return nil }
            let inp = num(r, "inputTokens") ?? 0
            let out = num(r, "outputTokens") ?? 0
            return UsageProviderRow(
                providerId: pid,
                calls: num(r, "calls") ?? 0,
                failures: num(r, "failures") ?? 0,
                inputTokens: inp,
                outputTokens: out,
                cacheReadTokens: num(r, "cacheReadTokens") ?? 0,
                cacheWriteTokens: num(r, "cacheWriteTokens") ?? 0,
                totalTokens: num(r, "totalTokens") ?? (inp + out),
                costKrw: costOf(r),
                costUsd: num(r, "costUsd") ?? 0,
                estKrw: num(r, "estKrw") ?? 0,
                sources: arr(r, "sources").compactMap(\.string)
            )
        }

        byAccount = arr(j, "byAccount").compactMap { r in
            guard let acct = str(r, "account") else { return nil }
            let inp = num(r, "inputTokens") ?? 0
            let out = num(r, "outputTokens") ?? 0
            return UsageAccountRow(
                account: acct,
                vendor: str(r, "vendor") ?? str(r, "providerId") ?? "",
                providerId: str(r, "providerId") ?? str(r, "vendor") ?? "",
                label: str(r, "label") ?? acct,
                status: str(r, "status"),
                blocked: str(r, "blocked"),
                headroom: num(r, "headroom"),
                calls: num(r, "calls") ?? 0,
                failures: num(r, "failures") ?? 0,
                inputTokens: inp,
                outputTokens: out,
                cacheReadTokens: num(r, "cacheReadTokens") ?? 0,
                cacheWriteTokens: num(r, "cacheWriteTokens") ?? 0,
                totalTokens: num(r, "totalTokens") ?? (inp + out),
                costKrw: costOf(r),
                costUsd: num(r, "costUsd") ?? 0,
                estKrw: num(r, "estKrw") ?? 0,
                fiveHour: parseAccountWindow(r["fiveHour"], fallbackWindow: "five_hour"),
                sevenDay: parseAccountWindow(r["sevenDay"], fallbackWindow: "seven_day"),
                mostConstrained: parseAccountWindow(r["mostConstrained"]),
                lastReadingAt: date(r, "lastReadingAt"),
                budget: r["budget"].flatMap { b -> UsageAccountBudget? in
                    guard let d = num(b, "dailyKrw"), let m = num(b, "monthlyKrw") else { return nil }
                    return UsageAccountBudget(
                        dailyKrw: d, monthlyKrw: m,
                        usedTodayKrw: num(b, "usedTodayKrw") ?? 0, usedMonthKrw: num(b, "usedMonthKrw") ?? 0,
                        remainingTodayKrw: num(b, "remainingTodayKrw") ?? max(0, d - (num(b, "usedTodayKrw") ?? 0)),
                        remainingMonthKrw: num(b, "remainingMonthKrw") ?? max(0, m - (num(b, "usedMonthKrw") ?? 0)),
                        dailyPct: num(b, "dailyPct") ?? 0, monthlyPct: num(b, "monthlyPct") ?? 0)
                },
                balance: r["balance"].flatMap { b -> UsageAccountBalance? in
                    guard let total = num(b, "amount") ?? num(b, "total") else { return nil }
                    return UsageAccountBalance(currency: str(b, "currency") ?? "USD", total: total,
                                               granted: num(b, "granted"), toppedUp: num(b, "toppedUp"), fetchedAt: date(b, "fetchedAt"))
                },
                balanceError: str(r, "balanceError"),
                usageWindows: r["usageWindows"].flatMap { w -> UsageAccountPeriods? in
                    func period(_ k: String) -> UsageAccountPeriod? {
                        guard let p = w[k] else { return nil }
                        return UsageAccountPeriod(calls: num(p, "calls") ?? 0, totalTokens: num(p, "totalTokens") ?? 0,
                                                  costUsd: num(p, "costUsd") ?? 0, estKrw: num(p, "estKrw") ?? 0)
                    }
                    guard let t = period("today"), let w7 = period("last7d"), let w30 = period("last30d") else { return nil }
                    return UsageAccountPeriods(today: t, last7d: w7, last30d: w30)
                },
                plan: str(r, "plan"),
                planLabel: str(r, "planLabel"),
                windows: arr(r, "windows").compactMap { parseAccountWindow($0) },
                blockInfo: r["blockInfo"].flatMap { b -> UsageBlockInfo? in
                    guard case .object = b, bool(b, "blocked") != false,
                          let reason = str(b, "reason")?.trimmingCharacters(in: .whitespacesAndNewlines), !reason.isEmpty else { return nil }
                    return UsageBlockInfo(reason: reason, resetsAt: date(b, "resetsAt"), kind: str(b, "kind"), windowKind: str(b, "windowKind"))
                }
            )
        }

        func makeRow(_ r: JSONValue, id: String, name: String, detail: String? = nil) -> UsageBreakdownRow {
            let inp = num(r, "inputTokens") ?? 0
            let out = num(r, "outputTokens") ?? 0
            let tok = num(r, "totalTokens") ?? (inp + out)
            return UsageBreakdownRow(
                id: id, name: name, detail: detail,
                calls: num(r, "calls") ?? 0, failures: num(r, "failures") ?? 0,
                totalTokens: tok, cost: costOf(r), est: num(r, "estKrw") ?? 0,
                subscription: bool(r, "subscription") ?? false, vendor: str(r, "providerId")
            )
        }

        byModel = arr(j, "byModel").enumerated().map { i, r in
            let model = str(r, "model") ?? str(r, "providerId") ?? "알 수 없음"
            return makeRow(r, id: "m\(i)-\(model)", name: str(r, "label") ?? ModelDisplayName.codex(model) ?? model)
        }
        byPurpose = arr(j, "byPurpose").enumerated().map { i, r in
            let p = str(r, "purpose") ?? "기타"
            let label = str(r, "label") ?? purposeLabel(p)
            return makeRow(r, id: "p\(i)-\(p)", name: label ?? p, detail: label == nil ? nil : p)
        }
        byBot = arr(j, "byBot").enumerated().map { i, r in
            let id = str(r, "botId") ?? "?"
            return makeRow(r, id: "b\(i)-\(id)", name: str(r, "name") ?? id)
        }

        bySession = arr(j, "bySession").compactMap(parseSession)

        byTask = arr(j, "byTask").compactMap { r in
            guard let tid = str(r, "taskId") else { return nil }
            let inp = num(r, "inputTokens") ?? 0
            let out = num(r, "outputTokens") ?? 0
            return UsageTaskRow(
                taskId: tid,
                kind: str(r, "kind") ?? "llm_task",
                title: str(r, "title") ?? tid,
                botId: str(r, "botId"),
                botName: str(r, "botName"),
                calls: num(r, "calls") ?? 0,
                failures: num(r, "failures") ?? 0,
                inputTokens: inp,
                outputTokens: out,
                totalTokens: num(r, "totalTokens") ?? (inp + out),
                costUsd: num(r, "costUsd") ?? 0,
                estKrw: num(r, "estKrw") ?? 0
            )
        }

        if let br = j["burnRate"], case .object = br {
            let accts = arr(br, "accounts").compactMap { a -> UsageBurnRateAccount? in
                guard let acct = str(a, "account") else { return nil }
                return UsageBurnRateAccount(
                    account: acct,
                    vendor: str(a, "vendor") ?? str(a, "providerId") ?? "",
                    window: str(a, "window") ?? "five_hour",
                    usedPercent: num(a, "usedPercent") ?? 0,
                    ratePerHourPct: num(a, "ratePerHourPct"),
                    projectedThresholdAt: date(a, "projectedThresholdAt"),
                    projectedFullAt: date(a, "projectedFullAt"),
                    resetsAt: date(a, "resetsAt"),
                    alert: str(a, "alert") ?? "none",
                    kind: str(a, "kind"),
                    label: str(a, "label"),
                    windowDurationMins: int(a, "windowDurationMins"),
                    remainingPercent: num(a, "remainingPercent")
                )
            }
            let bp = br["backpressure"]
            burnRate = UsageBurnRate(
                tokensPerHour1h: num(br, "tokensPerHour1h") ?? 0,
                tokensPerHour24h: num(br, "tokensPerHour24h") ?? 0,
                estKrwPerHour: num(br, "estKrwPerHour") ?? 0,
                estKrwPerDay: num(br, "estKrwPerDay") ?? 0,
                projectedMonthEstKrw: num(br, "projectedMonthEstKrw") ?? 0,
                accounts: accts,
                backpressureLevel: str(bp, "level") ?? "normal",
                backpressureReasons: arr(bp, "reasons").compactMap(\.string),
                deferredJobs: arr(bp, "deferredJobs").compactMap(\.string)
            )
        } else {
            burnRate = nil
        }

        anomalies = arr(j, "anomalies").compactMap { a in
            guard let id = str(a, "id"), let summary = str(a, "summary") else { return nil }
            return UsageAnomaly(
                id: id,
                kind: str(a, "kind") ?? "token_spike",
                severity: str(a, "severity") ?? "warn",
                subject: str(a, "subject") ?? "fleet",
                summary: summary,
                recommendedAction: str(a, "recommendedAction") ?? "",
                detectedAt: date(a, "detectedAt")
            )
        }

        errors = arr(j, "byErrorKind").compactMap { e in
            guard let k = str(e, "errorKind") else { return nil }
            return (k, int(e, "count") ?? 0)
        }
    }
}

/// Pure formatting helpers for token counts, KRW, and limit ETAs (shared by AXCore & UI).
public enum UsageFormat {
    /// 1_420_000 → "1.4M", 185_000 → "185k", 950 → "950".
    public static func compactTokens(_ v: Double) -> String {
        guard v.isFinite else { return "0" }
        let absV = abs(v)
        if absV >= 1_000_000_000 { return String(format: "%.1fB", v / 1_000_000_000).replacingOccurrences(of: ".0B", with: "B") }
        if absV >= 1_000_000 { return String(format: "%.1fM", v / 1_000_000).replacingOccurrences(of: ".0M", with: "M") }
        if absV >= 10_000 { return "\(Int((v / 1_000).rounded()))k" }
        if absV >= 1_000 { return String(format: "%.1fk", v / 1_000).replacingOccurrences(of: ".0k", with: "k") }
        return Int(v.rounded()).formatted()
    }

    /// "₩12,300" (negative keeps sign).
    public static func krw(_ v: Double) -> String {
        guard v.isFinite else { return "₩0" }
        let mag = abs(v).rounded()
        let clamped = mag >= Double(Int.max) ? Int.max : Int(mag)
        return (v < 0 ? "-₩" : "₩") + clamped.formatted()
    }

    /// Short Korean relative ETA for projected limit / reset times: "약 45분 후", "약 2시간 10분 후", "곧".
    public static func etaLabel(to target: Date, now: Date = .now) -> String {
        let sec = target.timeIntervalSince(now)
        guard sec.isFinite, sec > 60 else { return "곧" }
        let rawMins = (sec / 60).rounded(.up)
        let mins = rawMins >= Double(Int.max) ? Int.max : Int(rawMins)
        if mins < 60 { return "약 \(mins)분 후" }
        let h = mins / 60, m = mins % 60
        if h < 24 { return m > 0 ? "약 \(h)시간 \(m)분 후" : "약 \(h)시간 후" }
        let d = h / 24, rh = h % 24
        return rh > 0 ? "약 \(d)일 \(rh)시간 후" : "약 \(d)일 후"
    }

    /// Ultra-compact reset countdown for status bars in pure Korean: "곧", "42분", "2시간 10분", "1일".
    public static func compactResetCountdown(to target: Date, now: Date = .now) -> String {
        let sec = target.timeIntervalSince(now)
        guard sec.isFinite, sec > 60 else { return "곧" }
        let rawMins = (sec / 60).rounded(.up)
        let mins = rawMins >= Double(Int.max) ? Int.max : Int(rawMins)
        if mins < 60 { return "\(mins)분" }
        let h = mins / 60, m = mins % 60
        if h < 24 { return m > 0 ? "\(h)시간 \(m)분" : "\(h)시간" }
        return "\(h / 24)일"
    }
}

/// One provider/account chip shown in the always-visible live rate-limit status bar (Mac & iOS).
/// Inspired by Orca's status-bar usage roster sorted tightest-limit-first (stablyai/orca, MIT: usage-tracking.mdx).
public struct RateLimitBarItem: Sendable, Hashable, Identifiable {
    public enum Level: String, Sendable, Hashable { case ok, warning, critical }
    public var id: String
    public var vendor: Vendor
    public var shortName: String
    public var label: String
    public var usedPercent: Int
    public var windowLabel: String
    public var resetsAt: Date?
    public var level: Level
    public var isBlocked: Bool
    public var isLiveReading: Bool

    public func resetCompact(now: Date = .now) -> String? {
        guard let resetsAt, resetsAt > now else { return nil }
        return UsageFormat.compactResetCountdown(to: resetsAt, now: now)
    }
}

/// Combined live rate-limit + usage summary for Mac menu bar, window status bar, iOS compact header, and Live Activity.
public struct UsageStatusBarSnapshot: Sendable, Hashable {
    public var items: [RateLimitBarItem]
    public var todayTokens: Double
    public var todayEstKrw: Double
    public var anomalyCount: Int
    public var backpressureLevel: String?

    public var tightest: RateLimitBarItem? { items.first }
    /// Returns the tightest rate-limit item for `vendor` (treating `.gemini` as `.agy`), falling back to overall `tightest`.
    public func preferred(for vendor: Vendor) -> RateLimitBarItem? {
        let normalized: Vendor = vendor == .gemini ? .agy : vendor
        return items.first(where: { ($0.vendor == .gemini ? .agy : $0.vendor) == normalized }) ?? tightest
    }
    /// True when any live rate-limit or backpressure threshold is warning/critical (used for Mac menu bar icon).
    public var hasLimitWarning: Bool {
        items.contains { $0.level != .ok } || backpressureLevel == "tight" || backpressureLevel == "critical"
    }
    public var hasWarning: Bool {
        hasLimitWarning || anomalyCount > 0
    }
    public var hasCritical: Bool {
        items.contains { $0.level == .critical } || backpressureLevel == "critical"
    }

    public static func build(
        report: UsageReport?,
        liveReadings: [String: DevLiveRateLimitReading] = [:],
        now: Date = .now
    ) -> UsageStatusBarSnapshot {
        var byKey: [String: RateLimitBarItem] = [:]
        // Server window labels per key so live SSE readings keep "주간"/"30일" instead of a hard-coded 7일.
        var shortLabelByKey: [String: String] = [:]
        var longLabelByKey: [String: String] = [:]
        var reportAt: [String: Date] = [:]
        var vendorKeys: [Vendor: [String]] = [:]

        // 1) Seed from `views/usage` account limit rows (composite vendor:account key avoids cross-vendor collision; keep newest duplicate)
        for acct in report?.byAccount ?? [] {
            let compositeKey = "\(acct.resolvedVendor.rawValue):\(acct.account)"
            // Treat nil timestamp as distantPast so a duplicate row without a timestamp never overwrites a timestamped reading.
            if let prevAt = reportAt[compositeKey], prevAt > (acct.lastReadingAt ?? .distantPast) { continue }
            let allWins = ([acct.mostConstrained, acct.fiveHour, acct.sevenDay].compactMap { $0 } + acct.windows)
            let anyWindowExpired = allWins.contains { $0.resetsAt.map { $0 <= now } ?? false }
            let activeWins = allWins.filter { $0.resetsAt.map { $0 > now } ?? true }
            let win: UsageAccountWindow? = activeWins.max { a, b in
                let aBlocked = a.alert == "blocked"
                let bBlocked = b.alert == "blocked"
                if aBlocked != bBlocked { return !aBlocked }
                return a.safeUsedPercent < b.safeUsedPercent
            }
            let isWindowBlock: Bool = {
                guard let kind = acct.blockInfo?.kind else { return true }
                return kind == "window_exhausted" || kind == "window_threshold" || kind == "rate_limit"
            }()
            func matchesWindowKey(_ w: UsageAccountWindow, _ rawKey: String) -> Bool {
                let k = rawKey.lowercased()
                let wk = w.kind?.lowercased()
                let ww = w.window?.lowercased()
                if wk == k || ww == k { return true }
                if (k == "5h" || k == "five_hour") && (wk == "5h" || ww == "five_hour") { return true }
                if (k == "7d" || k == "seven_day") && (wk == "7d" || ww == "seven_day") { return true }
                return false
            }
            let hasExplicitBlockedActiveWin = activeWins.contains { $0.alert == "blocked" }
            let stillBlockedByActiveWin = activeWins.contains { $0.alert == "blocked" || $0.safeUsedPercent >= 100 }
            let blocked: Bool = {
                // Active `windows[]` (or slot) entry with explicit `alert == "blocked"` must surface even if top-level `acct.isBlocked` is false.
                if hasExplicitBlockedActiveWin { return true }
                guard acct.isBlocked else { return false }
                if stillBlockedByActiveWin { return true }
                if let info = acct.blockInfo {
                    if let r = info.resetsAt {
                        if r > now { return true }
                        return !isWindowBlock
                    }
                    if let targetKind = info.windowKind, !targetKind.isEmpty {
                        let matching = allWins.filter { matchesWindowKey($0, targetKind) }
                        if !matching.isEmpty {
                            let allMatchingExpired = matching.allSatisfy { $0.resetsAt.map { $0 <= now } ?? false }
                            return allMatchingExpired ? !isWindowBlock : true
                        }
                    }
                }
                if let b = acct.blocked?.lowercased(), !b.isEmpty {
                    let matching = allWins.filter { matchesWindowKey($0, b) }
                    if !matching.isEmpty {
                        let allMatchingExpired = matching.allSatisfy { $0.resetsAt.map { $0 <= now } ?? false }
                        return !allMatchingExpired
                    }
                    if b == "five_hour" || b == "5h" || b == "seven_day" || b == "7d" || b == "30d" {
                        return true
                    }
                }
                let expiredBlockedWin = allWins.contains { ($0.resetsAt.map { $0 <= now } ?? false) && ($0.alert == "blocked" || $0.safeUsedPercent >= 100) }
                if isWindowBlock && (expiredBlockedWin || (anyWindowExpired && activeWins.isEmpty)) { return false }
                return true
            }()
            let safeUsed: Double = {
                if let win { return win.safeUsedPercent }
                return anyWindowExpired ? 0 : acct.peakPercent
            }()
            let pct = blocked ? 100 : Int(safeUsed.rounded())
            let level: RateLimitBarItem.Level = blocked || pct >= 95 ? .critical : (pct >= 80 || win?.isAtRisk == true) ? .warning : .ok
            let short = Self.shortLabel(vendor: acct.resolvedVendor, account: acct.account)
            let fallbackWinLabel = win?.windowLabel ?? acct.mostConstrained?.windowLabel ?? acct.fiveHour?.windowLabel ?? acct.sevenDay?.windowLabel ?? acct.windows.first?.windowLabel ?? "5시간"
            byKey[compositeKey] = RateLimitBarItem(
                id: compositeKey,
                vendor: acct.resolvedVendor,
                shortName: short,
                label: acct.label,
                usedPercent: pct,
                windowLabel: fallbackWinLabel,
                resetsAt: win?.resetsAt,
                level: level,
                isBlocked: blocked,
                isLiveReading: false
            )
            if let t = acct.lastReadingAt { reportAt[compositeKey] = t }
            if let f = acct.fiveHour { shortLabelByKey[compositeKey] = f.windowLabel }
            if let l = acct.sevenDay ?? acct.windows.first(where: { ($0.windowDurationMins ?? 0) > 1440 }) {
                longLabelByKey[compositeKey] = l.windowLabel
            }
            if vendorKeys[acct.resolvedVendor]?.contains(compositeKey) != true {
                vendorKeys[acct.resolvedVendor, default: []].append(compositeKey)
            }
        }

        // 2) Overlay fresh live SSE readings pushed directly from active CLI agents (ignore stale/reset readings)
        // Track the newest applied timestamp per resolved key so older readings never overwrite newer ones
        // (even when an account-less key like "claude:" collides with an explicit account key like "claude:main").
        var appliedAt: [String: Date] = reportAt
        let orderedReadings = liveReadings.sorted {
            let lhsAt = $0.value.at ?? .distantPast
            let rhsAt = $1.value.at ?? .distantPast
            if lhsAt != rhsAt { return lhsAt < rhsAt }
            return $0.key < $1.key
        }
        for (_, r) in orderedReadings {
            // Drop readings older than 10 minutes (using `receivedAt` strictly as expiry anchor for undated SSE events).
            if let ageAnchor = r.at ?? r.receivedAt, now.timeIntervalSince(ageAnchor) > 600 { continue }

            let activeFive = r.fiveHour.flatMap { w -> DevRateLimitWindowReading? in
                if let reset = w.resetsAtDate, reset <= now { return nil }
                return w
            }
            let activeSeven = r.sevenDay.flatMap { w -> DevRateLimitWindowReading? in
                if let reset = w.resetsAtDate, reset <= now { return nil }
                return w
            }
            // If reading carried window(s) and every one of them already reset, ignore it completely
            let hadWindow = r.fiveHour != nil || r.sevenDay != nil
            if hadWindow && activeFive == nil && activeSeven == nil { continue }

            // Resolve key: explicit account; or merge account-less reading ONLY when the vendor has a single known account
            // (for multi-account vendors, keep a separate vendor chip instead of overwriting an arbitrary account).
            // Same rule as the roster: canonical id → host-stripped id → sole account → new only when the vendor has none.
            let key: String
            let known = vendorKeys[r.vendor] ?? []
            let vprefix = "\(r.vendor.rawValue):"
            let rawAcct = r.account?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let stripped = rawAcct.split(separator: "/").last.map(String.init) ?? ""
            if let hit = known.first(where: { $0.lowercased() == (vprefix + rawAcct).lowercased() })
                ?? known.first(where: { !stripped.isEmpty && $0.lowercased() == (vprefix + stripped).lowercased() }) {
                key = hit
            } else if known.count == 1, let single = known.first {
                key = single
            } else if known.isEmpty {
                key = vprefix + stripped
                vendorKeys[r.vendor, default: []].append(key)
            } else {
                continue
            }

            // Do not let an older or timestamp-less live SSE reading overwrite a newer report or newer live reading
            if let prevAt = appliedAt[key], prevAt > (r.at ?? .distantPast) { continue }

            let existing = byKey[key]
            let fivePct = activeFive.map { $0.usedPercent.isFinite ? Int(min(100, max(0, $0.usedPercent)).rounded()) : 0 }
            let sevenPct = activeSeven.map { $0.usedPercent.isFinite ? Int(min(100, max(0, $0.usedPercent)).rounded()) : 0 }
            let blocked = r.status?.lowercased() == "rejected" || r.status?.lowercased() == "blocked"

            let chosenPct: Int
            let chosenReset: Date?
            let chosenLabel: String
            if fivePct == nil && sevenPct == nil {
                chosenPct = blocked ? 100 : (existing?.usedPercent ?? 0)
                chosenReset = existing?.resetsAt
                chosenLabel = existing?.windowLabel ?? "5시간"
            } else {
                let useSeven = (sevenPct ?? -1) > (fivePct ?? -1)
                let rawPct = max(0, min(100, useSeven ? (sevenPct ?? 0) : (fivePct ?? 0)))
                chosenPct = blocked ? 100 : rawPct
                chosenReset = useSeven ? activeSeven?.resetsAtDate : activeFive?.resetsAtDate
                chosenLabel = useSeven ? (longLabelByKey[key] ?? "주간") : (shortLabelByKey[key] ?? "5시간")
            }

            let level: RateLimitBarItem.Level = blocked || chosenPct >= 95 ? .critical : chosenPct >= 80 ? .warning : .ok
            let short = existing?.shortName ?? Self.shortLabel(vendor: r.vendor, account: r.account)
            let fallbackReset = existing?.windowLabel == chosenLabel ? existing?.resetsAt : nil
            byKey[key] = RateLimitBarItem(
                id: key,
                vendor: r.vendor,
                shortName: short,
                label: existing?.label ?? r.account ?? r.vendor.label,
                usedPercent: chosenPct,
                windowLabel: chosenLabel,
                resetsAt: chosenReset ?? fallbackReset,
                level: level,
                isBlocked: blocked,
                isLiveReading: true
            )
            if let at = r.at {
                appliedAt[key] = max(appliedAt[key] ?? .distantPast, at)
            }
        }

        // Sort tightest limit first (blocked > higher % > vendor name)
        let sorted = byKey.values.sorted {
            if $0.isBlocked != $1.isBlocked { return $0.isBlocked }
            if $0.usedPercent != $1.usedPercent { return $0.usedPercent > $1.usedPercent }
            return $0.id < $1.id
        }
        return UsageStatusBarSnapshot(
            items: sorted,
            todayTokens: report?.todayWindow?.totalTokens ?? report?.totalTokens ?? 0,
            todayEstKrw: report?.todayWindow?.estKrw ?? report?.estKrw ?? 0,
            anomalyCount: report?.anomalies.count ?? 0,
            backpressureLevel: report?.burnRate?.backpressureLevel
        )
    }

    private static func shortLabel(vendor: Vendor, account: String?) -> String {
        if let acct = account, acct.hasPrefix("claude-") {
            let suffix = String(acct.dropFirst("claude-".count))
            return suffix.isEmpty ? "Claude" : "Claude(\(suffix))"
        }
        switch vendor {
        case .claude: return "Claude"
        case .codex: return "Codex"
        case .agy: return "agy"
        case .gemini: return "Gemini"
        case .opencode: return "OpenCode"
        case .deepseek: return "DeepSeek"
        case .kimi: return "Kimi"
        case .grok: return "Grok"
        case .cursor: return "Cursor"
        case .copilot: return "Copilot"
        case .qwen: return "Qwen"
        }
    }
}

/// Quantizes rate-limit percentages for Live Activity updates so minor 1% jitter doesn't waste ActivityKit budget,
/// while blocked (100%) and critical (>=95%) limits surface immediately.
public enum LiveActivityRateLimit {
    public static func quantize(_ item: RateLimitBarItem?) -> (pct: Int?, vendor: String?) {
        guard let rl = item else { return (nil, nil) }
        if rl.isBlocked { return (100, rl.shortName) }
        if rl.usedPercent >= 95 { return (rl.usedPercent, rl.shortName) }
        guard rl.usedPercent >= 60 else { return (nil, nil) }
        return ((rl.usedPercent / 5) * 5, rl.shortName)
    }
}
