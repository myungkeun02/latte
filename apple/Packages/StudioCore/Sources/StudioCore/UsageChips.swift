import Foundation

// Per-provider usage chips & account roster model.
// Adapted from Orca's status-bar usage architecture (stablyai/orca, MIT):
// - src/renderer/src/components/status-bar/StatusBarUsageArea.tsx
// - src/renderer/src/components/status-bar/composition/status-bar-usage-collapse.ts
// - src/renderer/src/components/status-bar/usage/usage-health-tone.ts
// - src/renderer/src/components/status-bar/usage/usage-headline-sections.ts
// - src/renderer/src/components/status-bar/usage/usage-reset-caption.ts

/// Provider / model families surfaced as compact chips in the sidebar, status bar, Dev header, and Usage screen.
public enum UsageProviderFamily: String, CaseIterable, Codable, Sendable, Hashable, Identifiable {
    case claude
    case codex
    case agy
    case deepseek
    case kimi
    case opencode

    public var id: String { rawValue }

    /// Full family name shown in tooltips and roster section headers.
    public var displayName: String {
        switch self {
        case .claude: "Claude"
        case .codex: "Codex"
        case .agy: "agy/Gemini"
        case .deepseek: "DeepSeek"
        case .kimi: "Kimi"
        case .opencode: "OpenCode"
        }
    }

    /// Short name shown on wide/detailed chips.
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

    /// Single-letter fallback monogram (adapted from Orca StatusBarProviderSegment.tsx `getProviderLetter`).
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

    /// Bundled AX `Vendor` so chips reuse `AgentLogo` consistently with `UsageScreen` and `DevRoot`.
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

    /// Canonical display order: core trio first, optional providers after when present.
    public var sortOrder: Int {
        switch self {
        case .claude: 0
        case .codex: 1
        case .agy: 2
        case .deepseek: 3
        case .kimi: 4
        case .opencode: 5
        }
    }

    /// Resolves a provider family from vendor, providerId, or (as a prefix fallback) account id. Returns nil for unrecognized providers.
    public static func of(vendor: String? = nil, providerId: String? = nil, account: String? = nil) -> UsageProviderFamily? {
        func matchAuthoritative(_ raw: String) -> UsageProviderFamily? {
            // Check explicit `vendor:` and `provider/` host prefixes first so hosted third-party models
            // (e.g. `opencode:opencode-go/deepseek-v4-pro`, `opencode-go/kimi-k3`) stay under their host family.
            if raw == "opencode" || raw == "opencode-go" || raw.hasPrefix("opencode-") || raw.hasPrefix("opencode:") || raw.hasPrefix("opencode/") {
                return .opencode
            }
            if raw == "claude" || raw == "anthropic" || raw.hasPrefix("claude-") || raw.hasPrefix("claude:") || raw.hasPrefix("claude/") || raw.hasPrefix("anthropic:") || raw.hasPrefix("anthropic/") {
                return .claude
            }
            if raw == "codex" || raw == "openai" || raw.hasPrefix("codex-") || raw.hasPrefix("codex:") || raw.hasPrefix("codex/") || raw.hasPrefix("openai") {
                return .codex
            }
            if raw == "agy" || raw == "antigravity" || raw == "gemini" || raw == "google"
                || raw.hasPrefix("agy-") || raw.hasPrefix("agy:") || raw.hasPrefix("agy/")
                || raw.hasPrefix("gemini-") || raw.hasPrefix("gemini:") || raw.hasPrefix("gemini/") {
                return .agy
            }
            if raw == "deepseek" || raw.hasPrefix("deepseek") {
                return .deepseek
            }
            if raw == "kimi" || raw == "moonshot" || raw.hasPrefix("kimi") || raw.hasPrefix("moonshot") {
                return .kimi
            }
            if raw.contains("opencode") { return .opencode }
            if raw.contains("anthropic") { return .claude }
            if raw.contains("gpt") { return .codex }
            if raw.contains("antigravity") || raw.contains("gemini") { return .agy }
            if raw.contains("deepseek") { return .deepseek }
            if raw.contains("moonshot") { return .kimi }
            return nil
        }

        let cleanVendor = vendor?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? ""
        let cleanProvider = providerId?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? ""
        for raw in [cleanVendor, cleanProvider] where !raw.isEmpty {
            if let fam = matchAuthoritative(raw) { return fam }
        }
        // Only infer from account id when vendor & providerId are both empty, using strict prefixes so
        // arbitrary account names (e.g. "my-gpt-test" on an unknown vendor) are never misclassified.
        guard cleanVendor.isEmpty && cleanProvider.isEmpty,
              let cleanAcct = account?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
              !cleanAcct.isEmpty else {
            return nil
        }
        if cleanAcct == "claude" || cleanAcct.hasPrefix("claude-") || cleanAcct.hasPrefix("claude:") || cleanAcct.hasPrefix("anthropic-") {
            return .claude
        }
        if cleanAcct == "codex" || cleanAcct.hasPrefix("codex-") || cleanAcct.hasPrefix("codex:") || cleanAcct.hasPrefix("openai-") {
            return .codex
        }
        if cleanAcct == "agy" || cleanAcct == "antigravity" || cleanAcct == "gemini"
            || cleanAcct.hasPrefix("agy-") || cleanAcct.hasPrefix("agy:") || cleanAcct.hasPrefix("antigravity-") || cleanAcct.hasPrefix("gemini-") {
            return .agy
        }
        if cleanAcct == "deepseek" || cleanAcct.hasPrefix("deepseek-") || cleanAcct.hasPrefix("deepseek:") { return .deepseek }
        if cleanAcct == "kimi" || cleanAcct == "moonshot" || cleanAcct.hasPrefix("kimi-") || cleanAcct.hasPrefix("moonshot-") { return .kimi }
        if cleanAcct == "opencode" || cleanAcct.hasPrefix("opencode-") || cleanAcct.hasPrefix("opencode:") { return .opencode }
        return nil
    }
}

/// Urgency threshold tier for usage chips and window bars:
/// `< 70%` normal, `70–90%` warn, `> 90%` (or blocked) danger.
public enum UsageChipLevel: String, Sendable, Hashable, Comparable {
    case normal
    case warn
    case danger

    public static let warnThreshold: Double = 70
    public static let dangerThreshold: Double = 90

    private var rank: Int {
        switch self {
        case .normal: 0
        case .warn: 1
        case .danger: 2
        }
    }

    public static func < (lhs: UsageChipLevel, rhs: UsageChipLevel) -> Bool {
        lhs.rank < rhs.rank
    }

    /// True when the chip should resist collapsing into `+N` on narrow bars (warn or danger).
    public var isUrgent: Bool { self != .normal }

    /// Computes level from consumption % (`<70` normal, `70...90` warn, `>90` or blocked danger)
    /// while also honoring explicit server alert signals (`"approaching"` -> `.warn`, `"over"`/`"blocked"` -> `.danger`).
    public static func from(usedPercent: Double?, isBlocked: Bool, alert: String? = nil) -> UsageChipLevel {
        if isBlocked { return .danger }
        let normalizedAlert = alert?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let alertLevel: UsageChipLevel = {
            switch normalizedAlert {
            case "blocked", "over": .danger
            case "approaching": .warn
            default: .normal
            }
        }()
        let pctLevel: UsageChipLevel = {
            guard let usedPercent, usedPercent.isFinite else { return .normal }
            let clamped = min(100, max(0, usedPercent))
            if clamped > dangerThreshold { return .danger }
            if clamped >= warnThreshold { return .warn }
            return .normal
        }()
        return max(alertLevel, pctLevel)
    }
}

/// Rate-limit window horizon (`5h` rolling session window vs `7d` weekly window).
public enum UsageChipWindowKind: String, Sendable, Hashable {
    case fiveHour = "five_hour"
    case sevenDay = "seven_day"

    public var shortLabel: String {
        switch self {
        case .fiveHour: "5h"
        case .sevenDay: "7d"
        }
    }

    public var koreanLabel: String {
        switch self {
        case .fiveHour: "5시간"
        case .sevenDay: "주간"
        }
    }
}

/// One normalized 5h or 7d quota window on an account.
public struct UsageChipWindow: Sendable, Hashable {
    public var kind: UsageChipWindowKind
    public var usedPercent: Double
    public var resetsAt: Date?
    public var ratePerHourPct: Double?
    public var etaThreshold: Date?
    public var etaFull: Date?
    public var alert: String
    /// True when derived from counted local usage rather than a live provider quota API reading.
    public var estimated: Bool
    /// Server label (`5시간` | `주간` | `30일`); nil on older servers / live-only readings.
    public var label: String?
    /// Actual window length in minutes from the server.
    public var durationMins: Int?
    /// Server window kind (`5h` | `7d` | `30d` …).
    public var serverKind: String?

    public init(
        kind: UsageChipWindowKind,
        usedPercent: Double,
        resetsAt: Date? = nil,
        ratePerHourPct: Double? = nil,
        etaThreshold: Date? = nil,
        etaFull: Date? = nil,
        alert: String = "none",
        estimated: Bool = false,
        label: String? = nil,
        durationMins: Int? = nil,
        serverKind: String? = nil
    ) {
        self.label = label
        self.durationMins = durationMins
        self.serverKind = serverKind
        self.kind = kind
        self.usedPercent = usedPercent.isFinite ? min(100, max(0, usedPercent)) : 0
        self.resetsAt = resetsAt
        self.ratePerHourPct = ratePerHourPct
        self.etaThreshold = etaThreshold
        self.etaFull = etaFull
        self.alert = alert
        self.estimated = estimated
    }

    public var roundedPercent: Int { Int(usedPercent.rounded()) }
    public var remainingPercent: Int { max(0, 100 - roundedPercent) }
    public var isBlocked: Bool { alert == "blocked" }

    /// Window label shown to people: server label → derived from duration → kind fallback.
    public var displayLabel: String {
        if let label = label?.trimmingCharacters(in: .whitespacesAndNewlines), !label.isEmpty { return label }
        if let mins = durationMins, let derived = UsageChipsFormat.windowLabel(durationMins: mins) { return derived }
        return kind.koreanLabel
    }

    /// Short tag for compact chips ("5h", "7d", "30d").
    public var shortTag: String { serverKind ?? kind.shortLabel }

    /// "5시간 창 72% 남음 · 18:40에 초기화".
    public func limitLine(now: Date = .now, calendar: Calendar = .current) -> String {
        UsageChipsFormat.limitLine(label: displayLabel, usedPercent: usedPercent, resetsAt: resetsAt,
                                   estimated: estimated, now: now, calendar: calendar)
    }

    /// Copy carrying another window's server metadata (label/duration/kind) — used when a live reading refreshes a slot.
    func inheritingMetadata(from other: UsageChipWindow?) -> UsageChipWindow {
        guard let other else { return self }
        var copy = self
        if copy.label == nil { copy.label = other.label }
        if copy.durationMins == nil { copy.durationMins = other.durationMins }
        if copy.serverKind == nil { copy.serverKind = other.serverKind }
        return copy
    }
    public var level: UsageChipLevel { UsageChipLevel.from(usedPercent: usedPercent, isBlocked: isBlocked, alert: alert) }

    public func resetCountdown(now: Date = .now) -> String? {
        UsageChipsFormat.resetCountdown(to: resetsAt, now: now)
    }

    public func resetSentence(now: Date = .now) -> String? {
        UsageChipsFormat.resetSentence(to: resetsAt, now: now)
    }

    /// Returns true if `self` is strictly tighter than `other` (blocked > higher % > sooner pending reset > has pending reset > 5h).
    public func isTighter(than other: UsageChipWindow, now: Date = .now) -> Bool {
        if isBlocked != other.isBlocked { return isBlocked }
        if abs(usedPercent - other.usedPercent) > 0.001 {
            return usedPercent > other.usedPercent
        }
        let selfPending = resetsAt.flatMap { $0 > now ? $0 : nil }
        let otherPending = other.resetsAt.flatMap { $0 > now ? $0 : nil }
        if let sp = selfPending, let op = otherPending, sp != op {
            return sp < op
        }
        if (selfPending != nil) != (otherPending != nil) {
            return selfPending != nil
        }
        return kind == .fiveHour && other.kind == .sevenDay
    }

    /// Picks the tightest window between 5h and 7d (blocked > higher % > sooner pending reset > has pending reset > 5h).
    public static func tightest(fiveHour: UsageChipWindow?, sevenDay: UsageChipWindow?, now: Date = .now) -> UsageChipWindow? {
        switch (fiveHour, sevenDay) {
        case (nil, nil): return nil
        case (let f?, nil): return f
        case (nil, let s?): return s
        case (let f?, let s?):
            return s.isTighter(than: f, now: now) ? s : f
        }
    }
}

/// One account row inside the usage roster popover / sheet.
public struct UsageRosterAccount: Sendable, Hashable, Identifiable {
    public var id: String
    public var family: UsageProviderFamily
    public var vendor: Vendor?
    public var label: String
    public var status: String?
    public var blocked: String?
    public var headroom: Double?
    public var fiveHour: UsageChipWindow?
    public var sevenDay: UsageChipWindow?
    public var tightestWindow: UsageChipWindow?
    public var todayTokens: Double
    public var todayCostKrw: Double
    public var todayEstKrw: Double
    public var todayCalls: Double
    public var isPreferredByRouter: Bool
    public var isLiveReading: Bool
    public var lastReadingAt: Date?
    /// Exact plan label from the server; nil when unknown or on older servers.
    public var planLabel: String? = nil
    /// Specific Korean block reason from `blockInfo.reason`.
    public var blockReason: String? = nil
    public var blockResetsAt: Date? = nil
    /// Prepaid API balance (DeepSeek / Kimi).
    public var balance: UsageAccountBalance? = nil
    /// Server windows beyond the 5h / long slots (e.g. a 3rd window), shown after the slots.
    public var extraWindows: [UsageChipWindow] = []

    public init(
        id: String,
        family: UsageProviderFamily,
        vendor: Vendor?,
        label: String,
        status: String? = nil,
        blocked: String? = nil,
        headroom: Double? = nil,
        fiveHour: UsageChipWindow? = nil,
        sevenDay: UsageChipWindow? = nil,
        tightestWindow: UsageChipWindow? = nil,
        todayTokens: Double = 0,
        todayCostKrw: Double = 0,
        todayEstKrw: Double = 0,
        todayCalls: Double = 0,
        isPreferredByRouter: Bool = false,
        isLiveReading: Bool = false,
        lastReadingAt: Date? = nil
    ) {
        self.id = id
        self.family = family
        self.vendor = vendor
        self.label = label
        self.status = status
        self.blocked = blocked
        self.headroom = headroom
        self.fiveHour = fiveHour
        self.sevenDay = sevenDay
        self.tightestWindow = tightestWindow ?? UsageChipWindow.tightest(fiveHour: fiveHour, sevenDay: sevenDay)
        self.todayTokens = todayTokens
        self.todayCostKrw = todayCostKrw
        self.todayEstKrw = todayEstKrw
        self.todayCalls = todayCalls
        self.isPreferredByRouter = isPreferredByRouter
        self.isLiveReading = isLiveReading
        self.lastReadingAt = lastReadingAt
    }

    public var isBlocked: Bool {
        if let b = blocked, !b.isEmpty { return true }
        let st = status?.lowercased()
        if st == "rejected" || st == "blocked" { return true }
        return fiveHour?.isBlocked == true || sevenDay?.isBlocked == true || extraWindows.contains(where: \.isBlocked)
    }

    public var hasQuotaWindow: Bool { fiveHour != nil || sevenDay != nil || !extraWindows.isEmpty }
    public var isEstimated: Bool { tightestWindow?.estimated == true }

    /// Every window to render, shortest first.
    public var allWindows: [UsageChipWindow] {
        [fiveHour, sevenDay].compactMap { $0 } + extraWindows
    }

    /// Plan text: server label or "플랜 확인 안 됨".
    public var planDisplay: String { UsageBlockInfo.planDisplay(planLabel) }
    /// True when the plan could not be read (nil or the server's "플랜 확인 안 됨") — render muted.
    public var isPlanUnknown: Bool { UsageBlockInfo.isUnknownPlan(planLabel) }

    /// "잔액 $61.46" for API accounts.
    public var balanceLabel: String? { balance?.remainingLabel }

    /// Per-window lines: "5시간 창 72% 남음 · 18:40에 초기화", …
    public func limitLines(now: Date = .now, calendar: Calendar = .current) -> [String] {
        allWindows.map { $0.limitLine(now: now, calendar: calendar) }
    }

    /// Specific block reason instead of a bare "차단" ("30일 한도 100% 소진 · 1/7 17:09 초기화"). Nil when not blocked.
    public func blockReasonLine(now: Date = .now, calendar: Calendar = .current) -> String? {
        guard isBlocked else { return nil }
        if let reason = blockReason?.trimmingCharacters(in: .whitespacesAndNewlines), !reason.isEmpty {
            let reset = blockResetsAt ?? allWindows.first(where: { $0.isBlocked || $0.roundedPercent >= 100 })?.resetsAt
            return UsageChipsFormat.appendReset(reason, resetsAt: reset, now: now, calendar: calendar)
        }
        if let w = allWindows.filter({ $0.isBlocked || $0.roundedPercent >= 100 }).max(by: { $0.usedPercent < $1.usedPercent }) {
            return w.limitLine(now: now, calendar: calendar)
        }
        return UsageBlockInfo.legacyReason(blocked)
    }

    /// Short block reason without the reset clock (for badges / summaries).
    public var blockReasonShort: String? {
        guard isBlocked else { return nil }
        if let reason = blockReason?.trimmingCharacters(in: .whitespacesAndNewlines), !reason.isEmpty { return reason }
        if let w = allWindows.filter({ $0.isBlocked || $0.roundedPercent >= 100 }).max(by: { $0.usedPercent < $1.usedPercent }) {
            return "\(w.displayLabel) 한도 100% 소진"
        }
        return UsageBlockInfo.legacyReason(blocked)
    }

    /// Concise Korean age label for `lastReadingAt` (e.g. "방금 기준", "3분 전 기준"). Nil when no reading exists.
    public func lastReadingLabel(now: Date = .now) -> String? {
        Self.formatLastReading(lastReadingAt, now: now)
    }

    public static func formatLastReading(_ date: Date?, now: Date = .now) -> String? {
        guard let date else { return nil }
        let mins = max(0, Int(now.timeIntervalSince(date) / 60))
        return "\(UsageChipsFormat.ageMinutesLabel(mins)) 기준"
    }

    public var level: UsageChipLevel {
        UsageChipLevel.from(usedPercent: tightestWindow?.usedPercent, isBlocked: isBlocked, alert: tightestWindow?.alert)
    }

    /// Display cost string for today (actual KRW when metered API spend > 0, else estimated subscription value).
    public var todaySpendLabel: String {
        if todayCostKrw > 0 { return UsageFormat.krw(todayCostKrw) }
        return "환산 \(UsageFormat.krw(todayEstKrw))"
    }
}

/// Honest data freshness / connectivity state shown in chips and roster header.
public enum UsageFreshness: Sendable, Hashable {
    case live
    case stale(minutes: Int)
    case offline(minutes: Int?)
    case loadFailed
    case neverLoaded

    /// Readings older than 2 minutes (two missed 60s polls) are marked stale.
    public static let staleThresholdSeconds: TimeInterval = 120

    public var isStaleOrOffline: Bool {
        switch self {
        case .live: false
        case .stale, .offline, .loadFailed, .neverLoaded: true
        }
    }

    public var isOffline: Bool {
        if case .offline = self { return true }
        return false
    }

    public var isLoadFailed: Bool {
        if case .loadFailed = self { return true }
        return false
    }

    public var shortLabel: String {
        switch self {
        case .live:
            return "방금 갱신"
        case .stale(let mins):
            return UsageChipsFormat.ageMinutesLabel(max(1, mins))
        case .offline(let mins):
            if let mins, mins > 0 { return "오프라인 · \(UsageChipsFormat.ageMinutesLabel(mins))" }
            return "오프라인"
        case .loadFailed:
            return "불러오기 실패"
        case .neverLoaded:
            return "불러오는 중"
        }
    }

    public static func compute(
        updatedAt: Date?,
        isOnline: Bool,
        hasRefreshError: Bool,
        now: Date = .now
    ) -> UsageFreshness {
        if !isOnline {
            let mins = updatedAt.map { max(0, Int(now.timeIntervalSince($0) / 60)) }
            return .offline(minutes: mins)
        }
        guard let updatedAt else {
            // Online initial failure reports `.loadFailed` (distinct from `.offline` and `.neverLoaded`)
            // so the trigger, pill, and banner consistently say the fetch failed instead of "불러오는 중" or "오프라인".
            return hasRefreshError ? .loadFailed : .neverLoaded
        }
        let age = max(0, now.timeIntervalSince(updatedAt))
        let mins = Int(age / 60)
        if hasRefreshError || age >= staleThresholdSeconds {
            return .stale(minutes: max(1, mins))
        }
        return .live
    }
}

/// One per-provider usage chip shown in the sidebar / status bar / Dev header, backed by its account roster.
public struct ProviderUsageChip: Sendable, Hashable, Identifiable {
    public var family: UsageProviderFamily
    public var accounts: [UsageRosterAccount]
    public var tightestWindow: UsageChipWindow?
    /// True when the family cannot currently serve (all quota-tracked accounts are blocked, or sole account is blocked).
    public var isBlocked: Bool
    /// True when at least one account in this family is blocked.
    public var hasAnyBlockedAccount: Bool
    /// True when another non-preferred account in this family is warn/danger/blocked while the chip shows a healthier active seat.
    public var hasHotSeat: Bool = false
    /// Highest urgency level among non-preferred hot seats (orange for warn, red for danger/blocked).
    public var hotSeatLevel: UsageChipLevel? = nil
    /// Short summary of the hottest non-preferred seat for tooltips (e.g. "Claude Max · 개인 93%").
    public var hotSeatSummary: String? = nil
    public var preferredAccountId: String?
    public var todayTokens: Double
    public var todayCostKrw: Double
    public var todayEstKrw: Double
    public var isLiveReading: Bool
    public var lastReadingAt: Date?

    public var id: String { family.rawValue }

    public var level: UsageChipLevel {
        UsageChipLevel.from(usedPercent: tightestWindow?.usedPercent, isBlocked: isBlocked, alert: tightestWindow?.alert)
    }

    public var isEstimated: Bool { tightestWindow?.estimated == true }

    public var percentText: String {
        if isBlocked { return "차단" }
        if let w = tightestWindow { return w.estimated ? "~\(w.roundedPercent)%" : "\(w.roundedPercent)%" }
        if todayTokens > 0 { return UsageFormat.compactTokens(todayTokens) }
        return "0 tok"
    }

    public var shortWindowTag: String? {
        tightestWindow?.shortTag
    }

    public var hasQuotaWindow: Bool { tightestWindow != nil || isBlocked }

    public func resetCountdown(now: Date = .now) -> String? {
        tightestWindow?.resetCountdown(now: now)
    }

    /// Hover tooltip text (macOS `.help`) showing provider, tightest window %, reset countdown, and staleness.
    public func tooltipText(now: Date = .now, freshness: UsageFreshness, periodIsDaily: Bool = true) -> String {
        var parts: [String] = [family.displayName]
        if isBlocked {
            let reasons = accounts.compactMap { $0.blockReasonLine(now: now) }
            parts.append(reasons.first ?? "한도 도달")
        } else if let w = tightestWindow {
            parts.append("\(w.limitLine(now: now))\(w.estimated ? " (추정)" : "")")
            if let lr = lastReadingAt {
                let mins = max(0, Int(now.timeIntervalSince(lr) / 60))
                parts.append("\(UsageChipsFormat.ageMinutesLabel(mins)) 기준")
            }
        } else if todayTokens > 0 {
            let prefix = periodIsDaily ? "오늘" : "기간"
            parts.append("한도 추적 없음 · \(prefix) 사용량만")
            parts.append("\(UsageFormat.compactTokens(todayTokens)) tok")
            let spend = todayCostKrw > 0 ? UsageFormat.krw(todayCostKrw) : "환산 \(UsageFormat.krw(todayEstKrw))"
            parts.append(spend)
        } else {
            let prefix = periodIsDaily ? "오늘" : "기간"
            parts.append("한도 추적 없음 · \(prefix) 사용량만")
        }
        if let prefId = preferredAccountId, let pref = accounts.first(where: { $0.id == prefId }), accounts.count > 1 {
            parts.append("우선: \(pref.label)")
        }
        var line = parts.joined(separator: " · ")
        if hasHotSeat, let hotSummary = hotSeatSummary {
            line += "\n다른 계정 주의: \(hotSummary)"
        }
        if freshness.isStaleOrOffline && freshness != .neverLoaded {
            line += "\n\(freshness.shortLabel)"
        }
        return line
    }
}

/// Complete snapshot powering `UsageChipsBar` and `UsageRosterPopoverView`.
public struct UsageChipsSnapshot: Sendable, Hashable {
    /// Live SSE rate-limit readings older than this are dropped so they cannot shadow fresh `views/usage` snapshots indefinitely.
    public static let liveReadingMaxAgeSeconds: TimeInterval = 600

    public var chips: [ProviderUsageChip]
    public var todayTokens: Double
    public var todayEstKrw: Double
    public var anomalyCount: Int
    public var backpressureLevel: String?
    public var updatedAt: Date?
    public var freshness: UsageFreshness
    /// True when account token/KRW totals come from `period=day`; false when using a multi-day fallback report.
    public var periodIsDaily: Bool

    public var hasWarning: Bool {
        chips.contains { $0.level == .warn || $0.level == .danger }
            || anomalyCount > 0
            || backpressureLevel == "tight"
            || backpressureLevel == "critical"
    }

    public var hasDanger: Bool {
        chips.contains { $0.level == .danger } || backpressureLevel == "critical"
    }

    public static func build(
        dailyReport: UsageReport?,
        fallbackReport: UsageReport? = nil,
        liveReadings: [String: DevLiveRateLimitReading] = [:],
        updatedAt: Date? = nil,
        isOnline: Bool = true,
        hasRefreshError: Bool = false,
        now: Date = .now
    ) -> UsageChipsSnapshot {
        let report = dailyReport ?? fallbackReport
        let periodIsDaily = dailyReport != nil || report?.period == "day"

        // Build per-account map keyed by composite `family:accountLower` so identical account ids across providers
        // (e.g. "main" on both Claude and Codex) never overwrite each other.
        var accountMap: [String: UsageRosterAccount] = [:]

        func syntheticAlert(forPercent pct: Double) -> String {
            if pct >= 100 { return "blocked" }
            if pct > 90 { return "over" }
            if pct >= 70 { return "approaching" }
            return "none"
        }

        // 1) Seed from `views/usage` `byAccount` rows (5h/7d windows, mostConstrained, headroom, tokens/KRW).
        let burnRateByCompositeKey: [String: Double] = Dictionary(
            (report?.burnRate?.accounts ?? []).compactMap { a -> (String, Double)? in
                guard let rate = a.ratePerHourPct else { return nil }
                let fam = UsageProviderFamily.of(vendor: a.vendor, account: a.account)?.rawValue ?? ""
                return ("\(fam):\(a.account.lowercased()):\(a.window)", rate)
            },
            uniquingKeysWith: { a, _ in a }
        )
        let burnRateByBareKey: [String: Double] = Dictionary(
            (report?.burnRate?.accounts ?? []).compactMap { a -> (String, Double)? in
                // Only index vendor-less rows into the bare fallback so one provider's burn rate never leaks onto another's matching account id.
                guard UsageProviderFamily.of(vendor: a.vendor, account: a.account) == nil,
                      let rate = a.ratePerHourPct else { return nil }
                return ("\(a.account.lowercased()):\(a.window)", rate)
            },
            uniquingKeysWith: { a, _ in a }
        )

        func normalizeServerWindow(_ w: UsageAccountWindow, kind: UsageChipWindowKind, family: UsageProviderFamily, accountLower: String) -> UsageChipWindow {
            // If a server snapshot window's reset time has already passed, clear stale high/blocked state until next poll.
            if let resetsAt = w.resetsAt, resetsAt <= now {
                return UsageChipWindow(
                    kind: kind,
                    usedPercent: 0,
                    resetsAt: nil,
                    ratePerHourPct: nil,
                    etaThreshold: nil,
                    etaFull: nil,
                    alert: "none",
                    label: w.label,
                    durationMins: w.windowDurationMins,
                    serverKind: w.kind
                )
            }
            let winKey = kind == .fiveHour ? "five_hour" : "seven_day"
            let rate = burnRateByCompositeKey["\(family.rawValue):\(accountLower):\(winKey)"]
                ?? burnRateByBareKey["\(accountLower):\(winKey)"]
                ?? w.ratePerHour.map { $0 * 100 }
            return UsageChipWindow(
                kind: kind,
                usedPercent: w.usedPercent,
                resetsAt: w.resetsAt,
                ratePerHourPct: rate,
                etaThreshold: w.etaThreshold,
                etaFull: w.etaFull,
                alert: w.alert,
                estimated: w.estimated,
                label: w.label,
                durationMins: w.windowDurationMins,
                serverKind: w.kind
            )
        }

        func isWindowBlock(_ info: UsageBlockInfo?) -> Bool {
            guard let kind = info?.kind else { return true }
            return kind == "window_exhausted" || kind == "window_threshold" || kind == "rate_limit"
        }

        /// Server kind for a window ("5h" / "7d" / "30d"), falling back to the legacy slot name.
        func serverKindOf(_ w: UsageAccountWindow) -> String? {
            if let k = w.kind, !k.isEmpty { return k }
            switch w.window {
            case "five_hour": return "5h"
            case "seven_day": return "7d"
            default: return nil
            }
        }
        func isShortWindow(_ w: UsageAccountWindow) -> Bool {
            if let mins = w.windowDurationMins { return mins <= 1440 }
            let k = serverKindOf(w) ?? ""
            return k.hasSuffix("h") || k.hasSuffix("m")
        }

        func resolveVendor(rawVendor: String?, family: UsageProviderFamily) -> Vendor {
            let rv = rawVendor?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            if rv == "google" || rv == "gemini" { return .gemini }
            if let rv, let v = Vendor(rawValue: rv) { return v }
            return family.vendor
        }

        let byAccountRows = report?.byAccount ?? []
        // Count distinct accounts sharing the same label WITHIN the same provider family so neither duplicate rows
        // for one account nor matching labels across different providers get unnecessary "(account)" suffixes.
        let uniqueAccountsByFamilyLabel: [String: Set<String>] = byAccountRows.reduce(into: [:]) { acc, row in
            if let fam = UsageProviderFamily.of(vendor: row.vendor, providerId: row.providerId, account: row.account) {
                acc["\(fam.rawValue):\(row.label)", default: []].insert(row.account.lowercased())
            }
        }
        let accountIdFamilies: [String: Set<UsageProviderFamily>] = byAccountRows.reduce(into: [:]) { acc, row in
            if let fam = UsageProviderFamily.of(vendor: row.vendor, providerId: row.providerId, account: row.account) {
                acc[row.account.lowercased(), default: []].insert(fam)
            }
        }

        for row in byAccountRows {
            guard let family = UsageProviderFamily.of(vendor: row.vendor, providerId: row.providerId, account: row.account) else {
                continue
            }
            let acctLower = row.account.lowercased()
            let compositeKey = "\(family.rawValue):\(acctLower)"
            // Never let an older or undated duplicate row overwrite a newer timestamped row for the same (family, account).
            if let prev = accountMap[compositeKey], let prevAt = prev.lastReadingAt, prevAt > (row.lastReadingAt ?? .distantPast) {
                continue
            }
            let anyServerWindowReset = (row.fiveHour?.resetsAt.map { $0 <= now } ?? false)
                || (row.sevenDay?.resetsAt.map { $0 <= now } ?? false)
                || (row.mostConstrained?.resetsAt.map { $0 <= now } ?? false)
                || row.windows.contains { $0.resetsAt.map { $0 <= now } ?? false }
            var five = row.fiveHour.map { normalizeServerWindow($0, kind: .fiveHour, family: family, accountLower: acctLower) }
            var seven = row.sevenDay.map { normalizeServerWindow($0, kind: .sevenDay, family: family, accountLower: acctLower) }
            var tightest = UsageChipWindow.tightest(fiveHour: five, sevenDay: seven, now: now)
            // Merge the server `windows[]` list (labels from `windowDurationMins`) into the 5h / long slots + extras.
            var extras: [UsageChipWindow] = []
            if !row.windows.isEmpty {
                if five == nil && seven == nil {
                    let shortW = row.windows.first(where: isShortWindow)
                    let longW = row.windows.first(where: { !isShortWindow($0) })
                    five = shortW.map { normalizeServerWindow($0, kind: .fiveHour, family: family, accountLower: acctLower) }
                    seven = longW.map { normalizeServerWindow($0, kind: .sevenDay, family: family, accountLower: acctLower) }
                    for w in row.windows where w != shortW && w != longW {
                        extras.append(normalizeServerWindow(w, kind: isShortWindow(w) ? .fiveHour : .sevenDay, family: family, accountLower: acctLower))
                    }
                } else {
                    let fiveKind = five?.serverKind ?? row.fiveHour.flatMap(serverKindOf) ?? "5h"
                    let sevenKind = seven?.serverKind ?? row.sevenDay.flatMap(serverKindOf) ?? "7d"
                    for w in row.windows {
                        let k = serverKindOf(w)
                        if k == fiveKind, five != nil {
                            five = five?.inheritingMetadata(from: normalizeServerWindow(w, kind: .fiveHour, family: family, accountLower: acctLower))
                        } else if k == sevenKind, seven != nil {
                            seven = seven?.inheritingMetadata(from: normalizeServerWindow(w, kind: .sevenDay, family: family, accountLower: acctLower))
                        } else if k == fiveKind || k == sevenKind {
                            let slotKind: UsageChipWindowKind = k == fiveKind ? .fiveHour : .sevenDay
                            let n = normalizeServerWindow(w, kind: slotKind, family: family, accountLower: acctLower)
                            if slotKind == .fiveHour { five = n } else { seven = n }
                        } else if !isShortWindow(w), seven == nil {
                            seven = normalizeServerWindow(w, kind: .sevenDay, family: family, accountLower: acctLower)
                        } else if isShortWindow(w), five == nil {
                            five = normalizeServerWindow(w, kind: .fiveHour, family: family, accountLower: acctLower)
                        } else {
                            extras.append(normalizeServerWindow(w, kind: isShortWindow(w) ? .fiveHour : .sevenDay, family: family, accountLower: acctLower))
                        }
                    }
                }
                tightest = UsageChipWindow.tightest(fiveHour: five, sevenDay: seven, now: now)
            }
            if tightest == nil, let mc = row.mostConstrained {
                let kind: UsageChipWindowKind = mc.window == "seven_day" ? .sevenDay : .fiveHour
                let normalized = normalizeServerWindow(mc, kind: kind, family: family, accountLower: acctLower)
                tightest = normalized
                // Populate the corresponding window slot so the roster row renders a progress bar matching the header %.
                if kind == .sevenDay { seven = normalized } else { five = normalized }
            }
            // Clear blocked & rejected status if the blocked window itself has already passed its reset time.
            let blockedWindowReset: Bool = {
                let mcFiveReset = (row.mostConstrained?.window != "seven_day") ? row.mostConstrained?.resetsAt : nil
                let mcSevenReset = (row.mostConstrained?.window == "seven_day") ? row.mostConstrained?.resetsAt : nil
                let stillBlocked = five?.isBlocked == true || seven?.isBlocked == true || extras.contains(where: \.isBlocked)
                // A window-based `blockInfo` whose reset already passed is stale, whatever the legacy `blocked` value says.
                let blockInfoExpired: Bool = {
                    guard let info = row.blockInfo, let r = info.resetsAt, r <= now else { return false }
                    let windowKinds: Set<String> = ["window_exhausted", "window_threshold", "rate_limit"]
                    return info.kind.map(windowKinds.contains) ?? true
                }()
                if let b = row.blocked, !b.isEmpty {
                    if b == "five_hour", let r = row.fiveHour?.resetsAt ?? mcFiveReset, r <= now { return true }
                    if b == "seven_day", let r = row.sevenDay?.resetsAt ?? mcSevenReset, r <= now { return true }
                    if b == "five_hour" || b == "seven_day" { return false }
                    // `blocked: "status"` (or other) from a rejected window: unblock once that window/blockInfo reset passed.
                    if blockInfoExpired && !stillBlocked { return true }
                    if row.blockInfo == nil || isWindowBlock(row.blockInfo) {
                        return anyServerWindowReset && !stillBlocked
                    }
                    return false
                }
                let st = row.status?.lowercased()
                if st == "rejected" || st == "blocked" {
                    return (anyServerWindowReset || blockInfoExpired) && !stillBlocked
                }
                return false
            }()
            let effectiveBlocked: String? = blockedWindowReset ? nil : row.blocked
            let effectiveStatus: String? = blockedWindowReset ? "allowed" : row.status
            // Invalidate server-computed headroom when any window reset so stale 0.0x/1.6x values cannot mislead routing or UI.
            let effectiveHeadroom: Double? = (blockedWindowReset || anyServerWindowReset) ? nil : row.headroom
            let displayLabel = (uniqueAccountsByFamilyLabel["\(family.rawValue):\(row.label)"]?.count ?? 0) > 1
                ? "\(row.label) (\(row.account))"
                : row.label
            let resolvedVendor = resolveVendor(rawVendor: row.vendor, family: family)
            let uniqueRowId = (accountIdFamilies[acctLower]?.count ?? 0) > 1 ? "\(family.rawValue):\(row.account)" : row.account
            var seeded = UsageRosterAccount(
                id: uniqueRowId,
                family: family,
                vendor: resolvedVendor,
                label: displayLabel,
                status: effectiveStatus,
                blocked: effectiveBlocked,
                headroom: effectiveHeadroom,
                fiveHour: five,
                sevenDay: seven,
                tightestWindow: tightest,
                todayTokens: row.totalTokens,
                todayCostKrw: row.costKrw,
                todayEstKrw: row.estKrw,
                todayCalls: row.calls,
                isPreferredByRouter: false,
                isLiveReading: false,
                lastReadingAt: row.lastReadingAt
            )
            seeded.planLabel = row.planLabel
            seeded.balance = row.balance
            seeded.extraWindows = extras
            if !blockedWindowReset, let info = row.blockInfo {
                // A window-exhaustion block whose reset already passed is stale.
                if let r = info.resetsAt, r <= now, info.kind == "window_exhausted" || info.kind == "window_threshold" {
                    // drop
                } else {
                    seeded.blockReason = info.reason
                    seeded.blockResetsAt = info.resetsAt
                }
            }
            accountMap[compositeKey] = seeded
        }

        // 2) Add any providers reported in `byProvider` that don't yet have an account row (e.g. DeepSeek, Kimi, OpenCode, Codex).
        let familiesWithAccounts = Set(accountMap.values.map(\.family))
        for p in report?.byProvider ?? [] where p.calls > 0 || p.totalTokens > 0 || p.estKrw > 0 || p.costKrw > 0 {
            guard let family = UsageProviderFamily.of(providerId: p.providerId),
                  !familiesWithAccounts.contains(family) else { continue }
            let syntheticId = "\(family.rawValue)-provider"
            let syntheticKey = "\(family.rawValue):\(syntheticId)"
            if var existing = accountMap[syntheticKey] {
                existing.todayTokens += p.totalTokens
                existing.todayCostKrw += p.costKrw
                existing.todayEstKrw += p.estKrw
                existing.todayCalls += p.calls
                accountMap[syntheticKey] = existing
            } else {
                accountMap[syntheticKey] = UsageRosterAccount(
                    id: syntheticId,
                    family: family,
                    vendor: family.vendor,
                    label: p.label,
                    todayTokens: p.totalTokens,
                    todayCostKrw: p.costKrw,
                    todayEstKrw: p.estKrw,
                    todayCalls: p.calls
                )
            }
        }

        // 3) Overlay newer, non-expired live SSE `rate_limit` readings pushed from active Dev Studio agents.
        // Sort deterministically by timestamp then canonical key so overlay order never depends on Dictionary hashing.
        let orderedReadings = liveReadings.values.sorted { a, b in
            let atA = a.at ?? .distantPast
            let atB = b.at ?? .distantPast
            if atA != atB { return atA < atB }
            return a.key < b.key
        }

        for reading in orderedReadings {
            let vendorToken = reading.rawVendor ?? reading.vendor.rawValue
            guard let family = UsageProviderFamily.of(vendor: vendorToken, account: reading.account) else { continue }
            // Drop expired live readings (using `receivedAt` as fallback age anchor for undated events).
            if let ageAnchor = reading.at ?? reading.receivedAt, now.timeIntervalSince(ageAnchor) > Self.liveReadingMaxAgeSeconds {
                continue
            }

            // Drop individual windows whose reset timestamp has already passed.
            let validFive: DevRateLimitWindowReading? = reading.fiveHour.flatMap { f in
                if let resetsAt = f.resetsAtDate, resetsAt <= now { return nil }
                return f
            }
            let validSeven: DevRateLimitWindowReading? = reading.sevenDay.flatMap { s in
                if let resetsAt = s.resetsAtDate, resetsAt <= now { return nil }
                return s
            }
            let rawStatus = reading.status?.trimmingCharacters(in: .whitespacesAndNewlines)
            let rawBlockedStatus = rawStatus?.lowercased() == "rejected" || rawStatus?.lowercased() == "blocked"
            let hadWindows = reading.fiveHour != nil || reading.sevenDay != nil
            // If the reading carried windows and ALL of them already passed their reset timestamp, drop it completely
            // (even when status was "rejected"/"blocked") so expired SSE limits never resurrect blocked state.
            if hadWindows && validFive == nil && validSeven == nil {
                continue
            }
            // If one window expired (e.g. 5h blocked & reset) while the other remains valid below 100%,
            // suppress the stale blocked status so the expired window cannot re-block the healthy account.
            let anyWindowExpired = (reading.fiveHour != nil && validFive == nil) || (reading.sevenDay != nil && validSeven == nil)
            let anyValidWindowBlocked = (validFive.map { $0.utilization >= 1.0 } ?? false)
                || (validSeven.map { $0.utilization >= 1.0 } ?? false)
            let isLiveBlockedStatus = rawBlockedStatus && !(anyWindowExpired && !anyValidWindowBlocked)
            let normalizedStatus: String? = (rawBlockedStatus && !isLiveBlockedStatus) ? "allowed" : rawStatus

            // Resolve the target row without ever creating a second row for a vendor the server lists once:
            // canonical id → host-stripped id → sole account of the family → new row only when the family has none.
            let familyKeys = accountMap.filter { $0.value.family == family }.map(\.key)
            let acctKey: String
            let rawAcctId: String
            switch Self.resolveLiveTarget(family: family, readingAccount: reading.account, familyKeys: familyKeys) {
            case .existing(let key):
                acctKey = key
                rawAcctId = accountMap[key]?.id ?? String(key.dropFirst(family.rawValue.count + 1))
            case .create(let id):
                acctKey = "\(family.rawValue):\(id.lowercased())"
                rawAcctId = id
            case .drop:
                continue
            }

            if var existing = accountMap[acctKey] {
                let readingTime = reading.at ?? .distantPast
                let isNewerThanExisting: Bool = {
                    guard let prev = existing.lastReadingAt else { return true }
                    return readingTime >= prev
                }()
                if isNewerThanExisting {
                    if let f = validFive {
                        let pct = min(100, max(0, f.utilization * 100))
                        let alert = syntheticAlert(forPercent: pct)
                        let inheritedReset = existing.fiveHour?.resetsAt.flatMap { $0 > now ? $0 : nil }
                        existing.fiveHour = UsageChipWindow(kind: .fiveHour, usedPercent: pct, resetsAt: f.resetsAtDate ?? inheritedReset, alert: alert, estimated: f.estimated == true)
                            .inheritingMetadata(from: existing.fiveHour)
                    }
                    if let s = validSeven {
                        let pct = min(100, max(0, s.utilization * 100))
                        let alert = syntheticAlert(forPercent: pct)
                        let inheritedReset = existing.sevenDay?.resetsAt.flatMap { $0 > now ? $0 : nil }
                        existing.sevenDay = UsageChipWindow(kind: .sevenDay, usedPercent: pct, resetsAt: s.resetsAtDate ?? inheritedReset, alert: alert, estimated: s.estimated == true)
                            .inheritingMetadata(from: existing.sevenDay)
                    }
                    // Invalidate stale server-computed headroom once live SSE updates a quota window.
                    if validFive != nil || validSeven != nil {
                        existing.headroom = nil
                    }
                    if let st = normalizedStatus, !st.isEmpty { existing.status = st }
                    // Clear stale blocked/rejected status when a newer reading reports below 100% and not blocked,
                    // even when the SSE payload omits `status` and only sends fresh window utilizations.
                    let stillBlockedByWindow = existing.fiveHour?.isBlocked == true || existing.sevenDay?.isBlocked == true
                    if !isLiveBlockedStatus && !stillBlockedByWindow {
                        existing.blocked = nil
                        existing.blockReason = nil
                        existing.blockResetsAt = nil
                        if (validFive != nil || validSeven != nil),
                           let prevSt = existing.status?.lowercased(),
                           prevSt == "rejected" || prevSt == "blocked" {
                            existing.status = "allowed"
                        }
                    }
                    existing.tightestWindow = UsageChipWindow.tightest(fiveHour: existing.fiveHour, sevenDay: existing.sevenDay, now: now)
                    existing.isLiveReading = reading.at != nil
                    if let rt = reading.at { existing.lastReadingAt = rt }
                    accountMap[acctKey] = existing
                }
            } else {
                let five = validFive.map { f -> UsageChipWindow in
                    let pct = min(100, max(0, f.utilization * 100))
                    return UsageChipWindow(kind: .fiveHour, usedPercent: pct, resetsAt: f.resetsAtDate, alert: syntheticAlert(forPercent: pct), estimated: f.estimated == true)
                }
                let seven = validSeven.map { s -> UsageChipWindow in
                    let pct = min(100, max(0, s.utilization * 100))
                    return UsageChipWindow(kind: .sevenDay, usedPercent: pct, resetsAt: s.resetsAtDate, alert: syntheticAlert(forPercent: pct), estimated: s.estimated == true)
                }
                let tight = UsageChipWindow.tightest(fiveHour: five, sevenDay: seven, now: now)
                let resolvedVendor = resolveVendor(rawVendor: reading.rawVendor, family: family)
                let collidesAcrossFamilies = accountMap.values.contains { $0.id.lowercased() == rawAcctId.lowercased() && $0.family != family }
                let uniqueId = collidesAcrossFamilies ? "\(family.rawValue):\(rawAcctId)" : rawAcctId
                accountMap[acctKey] = UsageRosterAccount(
                    id: uniqueId,
                    family: family,
                    vendor: resolvedVendor,
                    label: family.displayName,
                    status: normalizedStatus,
                    fiveHour: five,
                    sevenDay: seven,
                    tightestWindow: tight,
                    isPreferredByRouter: false,
                    isLiveReading: reading.at != nil,
                    lastReadingAt: reading.at
                )
            }
        }

        // 4) Group by provider family, select router-preferred account, and aggregate tightest chip window.
        let grouped = Dictionary(grouping: accountMap.values, by: \.family)
        let chips: [ProviderUsageChip] = UsageProviderFamily.allCases.compactMap { family in
            guard var accts = grouped[family], !accts.isEmpty else { return nil }
            let preferredId = Self.pickRouterPreferredAccountId(in: accts)
            for i in accts.indices {
                accts[i].isPreferredByRouter = (accts[i].id == preferredId)
            }
            // Sort accounts inside the roster: router-preferred first, then quota-tracked, then today's activity, then id.
            accts.sort { a, b in
                if a.isPreferredByRouter != b.isPreferredByRouter { return a.isPreferredByRouter }
                if a.isBlocked != b.isBlocked { return !a.isBlocked }
                if a.hasQuotaWindow != b.hasQuotaWindow { return a.hasQuotaWindow }
                if a.todayTokens != b.todayTokens { return a.todayTokens > b.todayTokens }
                return a.id < b.id
            }

            let tightest = Self.pickFamilyTightestWindow(in: accts, preferredAccountId: preferredId, now: now)
            let quotaAccounts = accts.filter(\.hasQuotaWindow)
            let hasAnyBlocked = accts.contains(where: \.isBlocked)
            let allBlocked = !quotaAccounts.isEmpty
                ? quotaAccounts.allSatisfy(\.isBlocked)
                : (accts.allSatisfy(\.isBlocked) && hasAnyBlocked)

            // Track whether a non-preferred seat in the family is warn/danger/blocked so the chip can show a subtle dot
            // while its headline % and urgency color truthfully reflect the active router-preferred capacity.
            let hotOtherSeats = accts.filter { acct in
                acct.id != preferredId && (acct.isBlocked || (acct.tightestWindow?.level.isUrgent ?? false))
            }
            let hottestOther = hotOtherSeats.max { a, b in
                if a.level != b.level { return a.level < b.level }
                let aPct = a.isBlocked ? 101 : (a.tightestWindow?.usedPercent ?? 0)
                let bPct = b.isBlocked ? 101 : (b.tightestWindow?.usedPercent ?? 0)
                return aPct < bPct
            }
            let hotSummary: String? = hottestOther.map { seat in
                if seat.isBlocked { return "\(seat.label) \(seat.blockReasonShort ?? "차단")" }
                if let w = seat.tightestWindow { return "\(seat.label) \(w.roundedPercent)%" }
                return seat.label
            }

            return ProviderUsageChip(
                family: family,
                accounts: accts,
                tightestWindow: tightest,
                isBlocked: allBlocked,
                hasAnyBlockedAccount: hasAnyBlocked,
                hasHotSeat: !allBlocked && hottestOther != nil,
                hotSeatLevel: allBlocked ? nil : hottestOther?.level,
                hotSeatSummary: allBlocked ? nil : hotSummary,
                preferredAccountId: preferredId,
                todayTokens: accts.reduce(0) { $0 + $1.todayTokens },
                todayCostKrw: accts.reduce(0) { $0 + $1.todayCostKrw },
                todayEstKrw: accts.reduce(0) { $0 + $1.todayEstKrw },
                isLiveReading: accts.contains(where: \.isLiveReading),
                lastReadingAt: accts.compactMap(\.lastReadingAt).max()
            )
        }

        // Only derive fallback freshness from `dailyReport?.until` — never pretend a 7-day fallback report means daily usage just loaded.
        let effectiveUpdatedAt = updatedAt ?? dailyReport?.until
        let freshness = UsageFreshness.compute(
            updatedAt: effectiveUpdatedAt,
            isOnline: isOnline,
            hasRefreshError: hasRefreshError,
            now: now
        )

        let summaryTokens: Double = periodIsDaily
            ? (dailyReport?.totalTokens ?? report?.totalTokens ?? 0)
            : (report?.totalTokens ?? 0)
        let summaryEstKrw: Double = periodIsDaily
            ? (dailyReport?.estKrw ?? report?.estKrw ?? 0)
            : (report?.estKrw ?? 0)

        return UsageChipsSnapshot(
            chips: chips,
            todayTokens: summaryTokens,
            todayEstKrw: summaryEstKrw,
            anomalyCount: report?.anomalies.count ?? 0,
            backpressureLevel: report?.burnRate?.backpressureLevel,
            updatedAt: effectiveUpdatedAt,
            freshness: freshness,
            periodIsDaily: periodIsDaily
        )
    }

    /// Where a live SSE `rate_limit` reading should land in the roster.
    public enum LiveReadingTarget: Equatable, Sendable {
        /// Merge into this existing composite key (`family:accountLower`).
        case existing(String)
        /// No row exists for the family yet: create one with this id.
        case create(String)
        /// The family has several accounts and none matches: ignore rather than invent a phantom row.
        case drop
    }

    /// Strips host prefixes ("mac-node/claude-default" → "claude-default") and whitespace, lowercased.
    static func normalizedLiveAccount(_ raw: String?) -> String {
        let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? ""
        guard let last = trimmed.split(separator: "/").last else { return "" }
        return String(last)
    }

    /// Resolves a live reading's account against the family's existing roster keys (`family:accountLower`).
    /// Rules: server canonical id when it matches → host-stripped match → the sole account of that vendor →
    /// create a row only when the vendor has none yet → otherwise drop (never a second row from a live reading).
    public static func resolveLiveTarget(
        family: UsageProviderFamily,
        readingAccount: String?,
        familyKeys: [String]
    ) -> LiveReadingTarget {
        let prefix = "\(family.rawValue):"
        let raw = readingAccount?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? ""
        let stripped = normalizedLiveAccount(readingAccount)
        let keys = familyKeys.sorted()
        if !raw.isEmpty, keys.contains(prefix + raw) { return .existing(prefix + raw) }
        if !stripped.isEmpty, keys.contains(prefix + stripped) { return .existing(prefix + stripped) }
        if keys.count == 1, let sole = keys.first { return .existing(sole) }
        if keys.isEmpty {
            return .create(stripped.isEmpty ? "\(family.rawValue)-cli" : stripped)
        }
        return .drop
    }

    /// Picks the account the AX router currently prefers within a provider family:
    /// non-blocked accounts ranked by explicit headroom descending (only when ALL eligible seats have fresh headroom,
    /// guaranteeing Strict Weak Ordering) → lower tightest % → more activity → deterministic id.
    static func pickRouterPreferredAccountId(in accounts: [UsageRosterAccount]) -> String? {
        let eligible = accounts.filter { !$0.isBlocked }
        guard !eligible.isEmpty else { return nil }
        // Only use headroom as primary sort key when every eligible seat carries a fresh finite headroom,
        // preventing non-transitive cycles across 3+ accounts and overflow traps on extreme values.
        let useHeadroom = eligible.allSatisfy { $0.headroom?.isFinite == true }
        return eligible.sorted { a, b in
            if useHeadroom, let ah = a.headroom, let bh = b.headroom {
                let aq = Int((min(1_000_000, max(-1_000_000, ah)) * 1000).rounded())
                let bq = Int((min(1_000_000, max(-1_000_000, bh)) * 1000).rounded())
                if aq != bq { return aq > bq }
            }
            let aUsed = a.tightestWindow?.usedPercent ?? -1
            let bUsed = b.tightestWindow?.usedPercent ?? -1
            // Among accounts with quota readings, lower used % has more immediate capacity (quantized for transitivity).
            if aUsed >= 0 && bUsed >= 0 {
                let aq = Int((aUsed * 1000).rounded())
                let bq = Int((bUsed * 1000).rounded())
                if aq != bq { return aq < bq }
            }
            if (aUsed >= 0) != (bUsed >= 0) {
                return aUsed >= 0
            }
            if a.todayCalls != b.todayCalls { return a.todayCalls > b.todayCalls }
            if a.todayTokens != b.todayTokens { return a.todayTokens > b.todayTokens }
            let aHasReset = a.tightestWindow?.resetsAt != nil
            let bHasReset = b.tightestWindow?.resetsAt != nil
            if aHasReset != bHasReset { return aHasReset }
            return a.id < b.id
        }.first?.id
    }

    /// Picks the representative tightest window for a provider family chip:
    /// 1) The router-preferred account's tightest window (so multi-account families truthfully reflect available capacity).
    /// 2) If preferred has no quota window, the least-constrained non-blocked account's tightest window.
    /// 3) If all accounts are blocked, the tightest window across blocked seats.
    private static func pickFamilyTightestWindow(
        in accounts: [UsageRosterAccount],
        preferredAccountId: String?,
        now: Date
    ) -> UsageChipWindow? {
        if let prefId = preferredAccountId,
           let pref = accounts.first(where: { $0.id == prefId }),
           let w = pref.tightestWindow {
            return w
        }
        let openWindows = accounts.filter { !$0.isBlocked }.compactMap(\.tightestWindow)
        if !openWindows.isEmpty {
            return openWindows.reduce(openWindows[0]) { cur, cand in
                if abs(cand.usedPercent - cur.usedPercent) > 0.001 {
                    return cand.usedPercent < cur.usedPercent ? cand : cur
                }
                return cand.isTighter(than: cur, now: now) ? cand : cur
            }
        }
        let windows = accounts.compactMap(\.tightestWindow)
        guard !windows.isEmpty else { return nil }
        return windows.reduce(windows[0]) { cur, cand in
            cand.isTighter(than: cur, now: now) ? cand : cur
        }
    }
}

// MARK: - Responsive Collapse Engine (adapted from Orca composition/status-bar-usage-collapse.ts, MIT)

/// Visual density selected for the chip strip based on available width.
public enum UsageChipsDisplayMode: String, Sendable, Hashable {
    /// Icon + short provider name + `%`.
    case detailed
    /// Narrow width: icon + `%` only.
    case compact
    /// Very narrow width: icon + `%` for fitting chips plus a `+N` overflow chip.
    case overflow
}

public struct UsageChipWidthSpec: Sendable, Hashable {
    public var id: String
    public var urgent: Bool
    public var detailedWidth: Double
    public var compactWidth: Double

    public init(id: String, urgent: Bool, detailedWidth: Double, compactWidth: Double) {
        self.id = id
        self.urgent = urgent
        self.detailedWidth = detailedWidth
        self.compactWidth = compactWidth
    }
}

public struct UsageChipsLayoutResult: Sendable, Hashable {
    public var mode: UsageChipsDisplayMode
    public var visibleIds: [String]
    public var collapsedIds: [String]

    public init(mode: UsageChipsDisplayMode, visibleIds: [String], collapsedIds: [String]) {
        self.mode = mode
        self.visibleIds = visibleIds
        self.collapsedIds = collapsedIds
    }
}

/// Deterministic responsive layout picker for per-provider usage chips.
/// Adapted from Orca `src/renderer/src/components/status-bar/composition/status-bar-usage-collapse.ts` (MIT).
public enum UsageChipsLayout {
    /// Safety slack so live percentage / countdown ticks don't oscillate width thresholds.
    public static let defaultSlack: Double = 4

    /// Picks the roomiest representation that fits `availableWidth`:
    /// 1) `.detailed` (icon + name + %)
    /// 2) `.compact` (icon + %)
    /// 3) `.overflow` (icon + % with calm chips collapsed from the end into `+N` before urgent chips)
    public static func choose(
        availableWidth: Double,
        chips: [UsageChipWidthSpec],
        chipGap: Double = 6,
        overflowChipWidth: Double = 32,
        slack: Double = defaultSlack
    ) -> UsageChipsLayoutResult {
        guard !chips.isEmpty else {
            return UsageChipsLayoutResult(mode: .detailed, visibleIds: [], collapsedIds: [])
        }
        let allIds = chips.map(\.id)
        let room = availableWidth - slack

        let detailedTotal = rowWidth(chips.map(\.detailedWidth), gap: chipGap)
        if detailedTotal <= room {
            return UsageChipsLayoutResult(mode: .detailed, visibleIds: allIds, collapsedIds: [])
        }

        let compactTotal = rowWidth(chips.map(\.compactWidth), gap: chipGap)
        // Never collapse a single chip into "+1": keep it visible in compact form.
        if compactTotal <= room || chips.count <= 1 {
            return UsageChipsLayoutResult(mode: .compact, visibleIds: allIds, collapsedIds: [])
        }

        let collapsed = pickCollapsedChips(
            chips: chips,
            overflowWidth: compactTotal - room,
            overflowChipWidth: overflowChipWidth,
            chipGap: chipGap
        )
        let collapsedSet = Set(collapsed)
        let visible = allIds.filter { !collapsedSet.contains($0) }
        return UsageChipsLayoutResult(mode: .overflow, visibleIds: visible, collapsedIds: collapsed)
    }

    /// Drops calm (non-urgent) chips from the end first, then urgent chips from the end, until the overflow and `+N` chip fit.
    public static func pickCollapsedChips(
        chips: [UsageChipWidthSpec],
        overflowWidth: Double,
        overflowChipWidth: Double,
        chipGap: Double
    ) -> [String] {
        guard overflowWidth > 0 else { return [] }
        // First collapsed chip introduces the `+N` chip and its gap.
        let needed = overflowWidth + overflowChipWidth + chipGap
        let dropOrder = Array(chips.filter { !$0.urgent }.reversed()) + Array(chips.filter(\.urgent).reversed())
        var collapsed: [String] = []
        var freed: Double = 0
        for chip in dropOrder {
            if freed >= needed { break }
            collapsed.append(chip.id)
            freed += chip.compactWidth + chipGap
        }
        return collapsed
    }

    /// Estimates chip widths in points using measured iOS/macOS `.caption2` metrics scaled by Dynamic Type
    /// so labels collapse cleanly to icons+% or `+N` only when they genuinely exceed available width.
    public static func estimatedWidthSpec(for chip: ProviderUsageChip, fontScale: Double = 1.0) -> UsageChipWidthSpec {
        let scale = max(1.0, fontScale)
        // Weight non-ASCII glyphs (e.g. Korean "차단") wider (~10.5pt) than ASCII digits/symbols (~6.2pt) so blocked chips never clip.
        let pctWidthRaw = chip.percentText.unicodeScalars.reduce(0.0) { acc, scalar in
            acc + (scalar.isASCII ? 6.2 : 10.5)
        } * scale
        let pctMin = (chip.isBlocked ? 23.0 : 18.0) * scale
        let pctWidth = max(pctMin, pctWidthRaw)
        let nameWidth = chip.family.shortLabel.unicodeScalars.reduce(0.0) { acc, scalar in
            acc + (scalar.isASCII ? 6.5 : 10.5)
        } * scale
        // Account for spacing (4) + pill padding (8) + 2 Korean glyphs (~20pt) at 9pt semibold so wide glyphs never clip.
        let estBadgeWidth: Double = (chip.isEstimated && !chip.isBlocked) ? (4 + 28 * scale) : 0
        // Compact: horizontal padding (12) + icon (12) + spacing (4) + percent + safety (2)
        let compact = 12 + 12 * scale + 4 + pctWidth + 2
        // Detailed: horizontal padding (14) + icon (12) + spacing (4) + name + spacing (4) + percent + optional 추정 badge + safety (2)
        let detailed = 14 + 12 * scale + 4 + nameWidth + 4 + pctWidth + estBadgeWidth + 2
        return UsageChipWidthSpec(
            id: chip.id,
            urgent: chip.level.isUrgent,
            detailedWidth: detailed.rounded(.up),
            compactWidth: compact.rounded(.up)
        )
    }

    private static func rowWidth(_ widths: [Double], gap: Double) -> Double {
        guard !widths.isEmpty else { return 0 }
        return widths.reduce(0, +) + gap * Double(max(0, widths.count - 1))
    }
}

// MARK: - Formatting helpers

public enum UsageChipsFormat {
    /// Compact Korean countdown until reset: "42분", "3시간 15분", "6일 6시간", or "곧". Nil if target is nil.
    public static func resetCountdown(to target: Date?, now: Date = .now) -> String? {
        guard let target else { return nil }
        let sec = target.timeIntervalSince(now)
        guard sec.isFinite, sec > 60 else { return "곧" }
        let rawMins = (sec / 60).rounded(.up)
        let mins = rawMins >= Double(Int.max) ? Int.max : Int(rawMins)
        if mins < 60 { return "\(mins)분" }
        let h = mins / 60
        let m = mins % 60
        if h < 24 { return m > 0 ? "\(h)시간 \(m)분" : "\(h)시간" }
        let d = h / 24
        let rh = h % 24
        return rh > 0 ? "\(d)일 \(rh)시간" : "\(d)일"
    }

    /// Full Korean reset phrase: "3시간 15분 후 리셋" or "곧 리셋". Nil if target is nil.
    public static func resetSentence(to target: Date?, now: Date = .now) -> String? {
        guard let target else { return nil }
        let sec = target.timeIntervalSince(now)
        guard sec.isFinite, sec > 60 else { return "곧 리셋" }
        guard let cd = resetCountdown(to: target, now: now) else { return nil }
        return "\(cd) 후 리셋"
    }

    /// Korean window label from its length, matching the server (`300 → 5시간`, `10080 → 주간`, `43200 → 30일`).
    public static func windowLabel(durationMins mins: Int) -> String? {
        guard mins > 0 else { return nil }
        if mins == 10_080 { return "주간" }
        if mins % 1440 == 0 { return "\(mins / 1440)일" }
        if mins % 60 == 0 { return "\(mins / 60)시간" }
        return "\(mins)분"
    }

    /// Reset clock: "18:40에 초기화" today, "12/20 09:00 초기화" on another day. Nil when unknown or past.
    public static func resetClock(_ target: Date?, now: Date = .now, calendar: Calendar = .current) -> String? {
        guard let target, target > now else { return nil }
        let c = calendar.dateComponents([.month, .day, .hour, .minute], from: target)
        let hm = String(format: "%02d:%02d", c.hour ?? 0, c.minute ?? 0)
        if calendar.isDate(target, inSameDayAs: now) { return "\(hm)에 초기화" }
        return "\(c.month ?? 0)/\(c.day ?? 0) \(hm) 초기화"
    }

    /// Appends " · <reset clock>" when the reset time is known and in the future.
    public static func appendReset(_ text: String, resetsAt: Date?, now: Date = .now, calendar: Calendar = .current) -> String {
        guard let clock = resetClock(resetsAt, now: now, calendar: calendar) else { return text }
        return "\(text) · \(clock)"
    }

    /// Per-window remaining line: "5시간 창 72% 남음 · 18:40에 초기화", "주간 40% 남음 · 12/20 09:00 초기화",
    /// "30일 한도 100% 소진 · 1/7 17:09 초기화". `label` comes from the server (never hard-coded).
    public static func limitLine(
        label: String,
        usedPercent: Double,
        resetsAt: Date?,
        estimated: Bool = false,
        now: Date = .now,
        calendar: Calendar = .current
    ) -> String {
        let used = usedPercent.isFinite ? Int(min(100, max(0, usedPercent)).rounded()) : 0
        let tilde = estimated ? "~" : ""
        let head: String
        if used >= 100 {
            head = "\(label) 한도 \(tilde)100% 소진"
        } else {
            let windowName = label.hasSuffix("시간") ? "\(label) 창" : label
            head = "\(windowName) \(tilde)\(100 - used)% 남음"
        }
        return appendReset(head, resetsAt: resetsAt, now: now, calendar: calendar)
    }

    /// Honest staleness label: "방금", "5분 전", "2시간 전", "3일 전".
    public static func ageMinutesLabel(_ minutes: Int) -> String {
        if minutes <= 0 { return "방금" }
        if minutes < 60 { return "\(minutes)분 전" }
        let hours = minutes / 60
        if hours < 24 { return "\(hours)시간 전" }
        return "\(hours / 24)일 전"
    }
}

// MARK: - Overlay Deep-Link State

/// Pure state transitions for usage & account roster overlays (`axstudio://usage`, `axstudio://usage-roster`,
/// and section switches that must dismiss open popovers/sheets regardless of active tab).
/// Uses per-target dismiss nonces so an opening overlay never races with its own dismiss handler, and
/// defers cross-modal transitions (`usage` ↔ `usage-roster` ↔ other local sheets) until `onDismiss`.
public struct UsageOverlayRouteState: Sendable, Hashable {
    public enum PendingOverlay: String, Sendable, Hashable {
        case usage
        case usageRoster
    }

    public enum DismissedModal: String, Sendable, Hashable {
        case usage
        case usageRoster
        case otherModal
    }

    public var showUsage = false
    public var showUsageRoster = false
    public var focusedFamily: UsageProviderFamily? = nil
    public var pendingOverlay: PendingOverlay? = nil
    /// Per-target monotonic dismiss nonces: each overlay only observes its own nonce, eliminating same-tick open/close races.
    public var dismissUsageNonce = 0
    public var dismissRosterNonce = 0
    public var dismissOtherModalsNonce = 0
    public var usageRequestNonce = 0
    public var rosterRequestNonce = 0

    public init(
        showUsage: Bool = false,
        showUsageRoster: Bool = false,
        focusedFamily: UsageProviderFamily? = nil,
        pendingOverlay: PendingOverlay? = nil,
        dismissUsageNonce: Int = 0,
        dismissRosterNonce: Int = 0,
        dismissOtherModalsNonce: Int = 0,
        usageRequestNonce: Int = 0,
        rosterRequestNonce: Int = 0
    ) {
        self.showUsage = showUsage
        self.showUsageRoster = showUsageRoster
        self.focusedFamily = focusedFamily
        self.pendingOverlay = pendingOverlay
        self.dismissUsageNonce = dismissUsageNonce
        self.dismissRosterNonce = dismissRosterNonce
        self.dismissOtherModalsNonce = dismissOtherModalsNonce
        self.usageRequestNonce = usageRequestNonce
        self.rosterRequestNonce = rosterRequestNonce
    }

    /// Dismisses usage sheets, roster popovers/sheets, and pending handoffs WITHOUT closing other modals (e.g. Approvals/Pairing).
    public mutating func dismissUsageOverlaysOnly() {
        pendingOverlay = nil
        showUsage = false
        showUsageRoster = false
        focusedFamily = nil
        dismissUsageNonce &+= 1
        dismissRosterNonce &+= 1
    }

    /// Dismisses all usage sheets, roster popovers/sheets, other modals, and pending handoffs across every scene.
    public mutating func dismissAllOverlays() {
        dismissUsageOverlaysOnly()
        dismissOtherModalsNonce &+= 1
    }

    public mutating func applyDeepLinkHost(
        _ host: String?,
        hasActiveLocalRosterPopover: Bool = false,
        hasActiveLocalUsageSheet: Bool = false,
        hasActiveOtherModal: Bool = false
    ) {
        switch host?.lowercased() {
        case "usage":
            focusedFamily = nil
            let rosterOpen = showUsageRoster || hasActiveLocalRosterPopover
            if rosterOpen || hasActiveOtherModal {
                pendingOverlay = .usage
                if rosterOpen {
                    showUsageRoster = false
                    dismissRosterNonce &+= 1
                }
                if hasActiveOtherModal {
                    dismissOtherModalsNonce &+= 1
                }
            } else {
                pendingOverlay = nil
                dismissRosterNonce &+= 1
                dismissOtherModalsNonce &+= 1
                if !hasActiveLocalUsageSheet {
                    showUsage = true
                    usageRequestNonce &+= 1
                }
            }
        case "usage-roster":
            focusedFamily = nil
            let usageOpen = showUsage || hasActiveLocalUsageSheet
            if usageOpen || hasActiveOtherModal {
                pendingOverlay = .usageRoster
                if usageOpen {
                    showUsage = false
                    dismissUsageNonce &+= 1
                }
                if hasActiveOtherModal {
                    dismissOtherModalsNonce &+= 1
                }
            } else {
                pendingOverlay = nil
                dismissUsageNonce &+= 1
                dismissOtherModalsNonce &+= 1
                showUsageRoster = true
                rosterRequestNonce &+= 1
            }
        case "approvals", "pair":
            // Preserve `dismissOtherModalsNonce` so opening Approvals or Pairing never immediately closes its own sheet.
            dismissUsageOverlaysOnly()
        case "room", "dev", "todos", "board", "rooms", "ledger", "spending", "calendar", "docs", "more":
            dismissAllOverlays()
        default:
            break
        }
    }

    public mutating func consumePendingOverlayAfterDismiss(dismissed: DismissedModal) {
        switch (dismissed, pendingOverlay) {
        case (.usage, .usageRoster):
            pendingOverlay = nil
            showUsageRoster = true
            rosterRequestNonce &+= 1
        case (.usageRoster, .usage):
            pendingOverlay = nil
            showUsage = true
            usageRequestNonce &+= 1
        case (.otherModal, .usage):
            pendingOverlay = nil
            showUsage = true
            usageRequestNonce &+= 1
        case (.otherModal, .usageRoster):
            pendingOverlay = nil
            showUsageRoster = true
            rosterRequestNonce &+= 1
        default:
            break
        }
    }
}
