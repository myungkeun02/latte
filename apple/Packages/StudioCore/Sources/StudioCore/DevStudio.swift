import Foundation

/// DevStudio API contract models. Decoding is lenient so older servers can omit optional fields.
public enum Vendor: String, Codable, Sendable, CaseIterable, Hashable {
    case claude, codex, agy, gemini, opencode, deepseek, kimi, grok, cursor, copilot, qwen
    public var label: String {
        switch self {
        case .claude: "Claude"
        case .codex: "Codex"
        case .agy: "Antigravity"
        case .gemini: "Gemini"
        case .opencode: "OpenCode"
        case .deepseek: "DeepSeek"
        case .kimi: "Kimi"
        case .grok: "Grok"
        case .cursor: "Cursor"
        case .copilot: "Copilot"
        case .qwen: "Qwen"
        }
    }

    public static func from(providerId: String) -> Vendor? {
        switch providerId.trimmed.lowercased() {
        case "claude", "anthropic": .claude
        case "codex", "openai": .codex
        case "agy", "antigravity": .agy
        case "gemini", "google": .gemini
        case "opencode", "opencode-go": .opencode
        case "deepseek": .deepseek
        case "kimi", "moonshot": .kimi
        case "grok", "xai": .grok
        case "cursor": .cursor
        case "copilot", "github-copilot": .copilot
        case "qwen", "alibaba": .qwen
        default: nil
        }
    }

    private static let prefixRules: [(Vendor, [String])] = [
        (.opencode, ["opencode"]),
        (.agy, ["agy", "antigravity"]),
        (.codex, ["codex", "openai", "gpt"]),
        (.claude, ["claude", "anthropic"]),
        (.gemini, ["gemini", "google"]),
        (.deepseek, ["deepseek"]),
        (.kimi, ["kimi", "moonshot"]),
        (.grok, ["grok", "xai"]),
        (.cursor, ["cursor"]),
        (.copilot, ["copilot", "github-copilot"]),
        (.qwen, ["qwen"]),
    ]
    private static let tokenRules: [(Vendor, [String])] = [
        (.opencode, ["opencode"]),
        (.agy, ["antigravity", "agy"]),
        (.claude, ["claude", "anthropic", "opus", "sonnet", "haiku"]),
        (.codex, ["codex", "gpt", "openai"]),
        (.gemini, ["gemini"]),
        (.deepseek, ["deepseek"]),
        (.kimi, ["kimi", "moonshot"]),
        (.grok, ["grok", "xai"]),
        (.cursor, ["cursor"]),
        (.copilot, ["copilot"]),
        (.qwen, ["qwen"]),
    ]

    /// Resolves a vendor from a model ID (`vendor:model`, `provider/model`, or bare model name).
    public static func from(modelName: String) -> Vendor? {
        let m = modelName.trimmed.lowercased()
        guard !m.isEmpty else { return nil }
        if let v = from(providerId: m) { return v }
        for sep in [Character(":"), Character("/")] {
            if let idx = m.firstIndex(of: sep), let v = from(providerId: String(m[..<idx])) { return v }
        }
        for (vendor, prefixes) in prefixRules {
            if prefixes.contains(where: { m.hasPrefix($0) }) { return vendor }
            if vendor == .codex && ((m.hasPrefix("chatgpt-") && m.dropFirst(8).first?.isNumber == true)
                || ["o1", "o3", "o4"].contains(where: { m == $0 || m.hasPrefix("\($0)-") })) { return .codex }
            if vendor == .claude && ["opus", "sonnet", "haiku"].contains(where: { m == $0 || m.hasPrefix("\($0)-") }) { return .claude }
        }
        let tokens = Set(m.components(separatedBy: CharacterSet.alphanumerics.inverted).filter { !$0.isEmpty })
        for (vendor, keys) in tokenRules where keys.contains(where: tokens.contains) { return vendor }
        return nil
    }

    public static func devHost(for id: String) -> Vendor? {
        let key = id.trimmed.lowercased()
        return (key == "gemini" || key == "google") ? .agy : from(providerId: key)
    }

    public static func activeHeaderVendors(from models: [DevModel]) -> [Vendor] {
        let present = Set(models.map { $0.vendor == .gemini ? .agy : $0.vendor })
        return present.isEmpty ? [.claude, .codex, .agy] : Vendor.allCases.filter { $0 != .gemini && present.contains($0) }
    }

    public static func of(model: String) -> Vendor { from(modelName: model) ?? .claude }

    public init(from decoder: Decoder) throws {
        let s = (try? decoder.singleValueContainer().decode(String.self)) ?? "claude"
        self = Vendor.from(providerId: s) ?? Vendor.of(model: s)
    }
}

public struct DevHost: Decodable, Sendable, Hashable, Identifiable {
    public var id: String
    public var label: String
    public var online: Bool
    public var lastSeenAt: Date?
    public var latencyMs: Int?
    public var activeAgents: Int?
    public var uptimeSec: Int?
    public var health: String?
    public var lastError: String?
    /// 1-minute load average (nil on older servers, like the three below).
    public var loadAvg1m: Double?
    /// Logical CPU cores.
    public var cpuCount: Int?
    public var totalMemMb: Int?
    /// Memory available to new work, in MB.
    public var freeMemMb: Int?

    public var isDegraded: Bool { online && (health == "degraded" || (latencyMs ?? 0) >= 1500) }
    public var resolvedHealth: String {
        guard online else { return "offline" }
        return health?.nonEmptyTrimmed ?? (isDegraded ? "degraded" : "healthy")
    }
    public var latencyLabel: String {
        guard online else { return "오프라인" }
        if id == "server" && (latencyMs ?? 0) == 0 { return "로컬" }
        guard let ms = latencyMs else { return "" }
        return ms >= 1000 ? String(format: "%.1fs", Double(ms) / 1000.0) : "\(ms)ms"
    }
    public var uptimeLabel: String? {
        guard online, let s = uptimeSec, s > 0 else { return nil }
        if s < 3600 { return "\(max(1, s / 60))분 가동" }
        let h = s / 3600
        return h < 48 ? "\(h)시간 가동" : "\(h / 24)일 가동"
    }
}

/// How hard a host's CPU works, from its 1-minute load average per core.
public enum DevHostPressure: Sendable, Hashable {
    case normal, busy, high
}

/// What a host's status dot says, from calm to alarming.
public enum DevHostStatusLevel: Sendable, Hashable {
    case healthy, offline, warning, critical

    public var label: String {
        switch self {
        case .healthy: "정상"
        case .offline: "연결 끊김"
        case .warning: "주의"
        case .critical: "위험"
        }
    }
}

/// CPU / RAM telemetry. Every value is nil when the server did not send it, sent nonsense, or the host is offline
/// (its last reading says nothing about now).
extension DevHost {
    static let busyLoadPerCore = 0.8
    /// Same limits as the server's offload guard: from here on it stops sending workers to the host.
    static let highLoadPerCore = 1.2
    static let lowFreeMemMb = 2048
    /// Far past the limits above: the host is barely usable.
    static let criticalLoadPerCore = 2.0
    static let criticalFreeMemMb = 1024

    private var validLoad: Double? {
        guard resolvedHealth != "offline", let l = loadAvg1m, l.isFinite, l >= 0 else { return nil }
        return l
    }
    private var validCpuCount: Int? { cpuCount.flatMap { $0 > 0 ? $0 : nil } }
    private var validTotalMemMb: Int? { totalMemMb.flatMap { $0 > 0 ? $0 : nil } }
    private var validFreeMemMb: Int? {
        guard resolvedHealth != "offline", let free = freeMemMb, free >= 0 else { return nil }
        return validTotalMemMb.map { min($0, free) } ?? free
    }

    public var loadPerCore: Double? {
        guard let load = validLoad, let cpus = validCpuCount else { return nil }
        return load / Double(cpus)
    }
    public var loadPressure: DevHostPressure? {
        guard let ratio = loadPerCore else { return nil }
        if ratio >= Self.highLoadPerCore { return .high }
        return ratio >= Self.busyLoadPerCore ? .busy : .normal
    }
    public var isLowMemory: Bool { validFreeMemMb.map { $0 < Self.lowFreeMemMb } ?? false }
    /// High load or low free memory: worth the owner's attention.
    public var hasResourcePressure: Bool { loadPressure == .high || isLowMemory }
    private var hasCriticalPressure: Bool {
        (loadPerCore ?? 0) >= Self.criticalLoadPerCore || validFreeMemMb.map { $0 < Self.criticalFreeMemMb } ?? false
    }
    /// Connection health and resource pressure in one level, so the dot still warns where the telemetry text is hidden.
    public var statusLevel: DevHostStatusLevel {
        if resolvedHealth == "offline" { return .offline }
        if hasCriticalPressure { return .critical }
        return hasResourcePressure || isDegraded ? .warning : .healthy
    }

    /// Order of the host strip, which may only show its first hosts: the filtered host, then pressured ones (worst
    /// first), then slow or offline ones, then the rest by label.
    public static func stripOrder(_ hosts: [DevHost], selected: String?) -> [DevHost] {
        func rank(_ h: DevHost) -> Int {
            if h.id == selected { return 4 }
            if h.hasResourcePressure { return h.statusLevel == .critical ? 3 : 2 }
            return h.statusLevel == .healthy ? 0 : 1
        }
        return hosts.map { (rank: rank($0), host: $0) }.sorted { a, b in
            if a.rank != b.rank { return a.rank > b.rank }
            return (a.host.label, a.host.id) < (b.host.label, b.host.id)
        }.map(\.host)
    }

    /// "부하 2.2/11" (load / cores), or "부하 2.2" when the core count is unknown.
    public var loadLabel: String? {
        guard let load = validLoad else { return nil }
        let value = String(format: "%.1f", load)
        return validCpuCount.map { "부하 \(value)/\($0)" } ?? "부하 \(value)"
    }
    /// "여유 5.6GB"
    public var freeMemLabel: String? { validFreeMemMb.map { "여유 \(Self.memoryLabel(mb: $0))" } }
    /// "부하 2.2/11 · 여유 5.6GB"
    public var telemetryLabel: String? { Self.joined([loadLabel, freeMemLabel]) }
    /// Only the parts under pressure, for tight spots.
    public var telemetryAlertLabel: String? {
        Self.joined([loadPressure == .high ? loadLabel : nil, isLowMemory ? freeMemLabel : nil])
    }
    /// Spelled out for tooltips and VoiceOver, where the tint says nothing.
    public var telemetryDetail: String? {
        let load = validLoad.map { load in
            let state = switch loadPressure {
            case .busy?: ", 바쁨"
            case .high?: ", 높음"
            default: ""
            }
            return "CPU 부하 \(String(format: "%.1f", load))\(validCpuCount.map { " (코어 \($0)개)" } ?? "")\(state)"
        }
        let memory = validFreeMemMb.map { free in
            let total = validTotalMemMb.map { " / 전체 \(Int((Double($0) / 1024).rounded()))GB" } ?? ""
            return "여유 메모리 \(Self.memoryLabel(mb: free))\(total)\(isLowMemory ? ", 부족" : "")"
        }
        return Self.joined([load, memory])
    }

    /// Everything a host chip shows by color alone: "개발 맥, 주의, CPU 부하 14.0 (코어 10개), 높음".
    public var chipAccessibilityLabel: String {
        [label, statusLevel.label, telemetryDetail].compactMap { $0 }.joined(separator: ", ")
    }

    private static func memoryLabel(mb: Int) -> String {
        mb < 1024 ? "\(mb)MB" : String(format: "%.1fGB", Double(mb) / 1024)
    }
    private static func joined(_ parts: [String?]) -> String? {
        let present = parts.compactMap { $0 }
        return present.isEmpty ? nil : present.joined(separator: " · ")
    }
}

extension DevHost {
    public init(id: String, label: String, online: Bool) { self.id = id; self.label = label; self.online = online }

    enum CodingKeys: String, CodingKey {
        case id, label, online, lastSeenAt, latencyMs, activeAgents, uptimeSec, health, lastError
        case loadAvg1m, cpuCount, totalMemMb, freeMemMb
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        label = try c.decode(String.self, forKey: .label)
        online = try c.decode(Bool.self, forKey: .online)
        lastSeenAt = try c.decodeIfPresent(Date.self, forKey: .lastSeenAt)
        latencyMs = try c.decodeIfPresent(Int.self, forKey: .latencyMs)
        activeAgents = try c.decodeIfPresent(Int.self, forKey: .activeAgents)
        uptimeSec = try c.decodeIfPresent(Int.self, forKey: .uptimeSec)
        health = try c.decodeIfPresent(String.self, forKey: .health)
        lastError = try c.decodeIfPresent(String.self, forKey: .lastError)
        // Telemetry is decoration: a bad reading is dropped alone, never with the host (and the whole host list).
        func number(_ k: CodingKeys) -> Double? {
            (try? c.decodeIfPresent(Double.self, forKey: k)).flatMap { $0.isFinite ? $0 : nil }
        }
        func whole(_ k: CodingKeys) -> Int? { number(k).flatMap { Int(exactly: $0.rounded()) } }
        loadAvg1m = number(.loadAvg1m)
        cpuCount = whole(.cpuCount)
        totalMemMb = whole(.totalMemMb)
        freeMemMb = whole(.freeMemMb)
    }
}

/// Presentation fallback for known Codex model IDs; server labels and wire IDs stay untouched.
public enum ModelDisplayName {
    public static func codex(_ raw: String) -> String? {
        let model = raw.hasPrefix("codex:") ? String(raw.dropFirst(6)) : raw
        guard let m = model.wholeMatch(of: /^gpt-([0-9]+(?:\.[0-9]+)?)-(astra|sol|terra|luna)$/) else { return nil }
        let name = "GPT-\(m.1)-\(m.2.capitalized)"
        return raw.hasPrefix("codex:") ? "Codex · \(name)" : name
    }

    public static func provider(vendor: String, id: String? = nil) -> String {
        let v = vendor.trimmed.lowercased(), i = (id ?? "").trimmed.lowercased()
        if v == "opencode-go" || i.hasPrefix("opencode-go/") || i.hasPrefix("opencode:opencode-go/") { return "OpenCode Go" }
        if v == "opencode" || i.hasPrefix("opencode:") {
            let route = i.hasPrefix("opencode:") ? String(i.dropFirst(9)) : ""
            return route.hasPrefix("deepseek/") ? "OpenCode · DeepSeek API" : "OpenCode"
        }
        if v == "deepseek" || v == "deepseek-api" { return "DeepSeek API" }
        if let known = Vendor.from(providerId: v) { return known.label }
        if !v.isEmpty { return vendor.trimmed }
        return Vendor.from(modelName: i).map { provider(vendor: $0.rawValue, id: id) } ?? ""
    }

    public static func plain(_ id: String) -> String {
        if let name = codex(id) { return name }
        guard let colon = id.firstIndex(of: ":") else { return id }
        let vendor = String(id[..<colon])
        var model = String(id[id.index(after: colon)...])
        if vendor.lowercased() == "opencode", let slash = model.firstIndex(of: "/") { model = String(model[model.index(after: slash)...]) }
        let host: String = switch vendor.lowercased() {
        case "agy": "agy"
        case "opencode", "deepseek": provider(vendor: vendor, id: id)
        default: Vendor.from(providerId: vendor)?.label ?? vendor
        }
        return model.isEmpty ? host : "\(host) · \(model)"
    }
}

/// One Korean vocabulary for reasoning effort across the Dev composer and the model tier chart.
public enum EffortDisplay {
    public static let choices: [String?] = [nil, "auto", "low", "medium", "high", "xhigh", "max"]
    public static func isAuto(_ raw: String?) -> Bool { raw?.trimmed.lowercased() == "auto" }
    public static func label(_ raw: String?) -> String {
        let t = (raw ?? "").trimmed
        return switch t.lowercased() {
        case "": "기본"
        case "auto": "자동"
        case "low", "minimal": "가볍게"
        case "medium": "보통"
        case "high": "깊게"
        case "xhigh": "아주 깊게"
        case "max": "최대"
        default: t
        }
    }
}

public struct DevModel: Decodable, Sendable, Hashable, Identifiable {
    public var id: String
    public var label: String
    public var vendor: Vendor
    public var model: String?
    public var summary: String?
    public var description: String?
    public var chipLabel: String {
        guard vendor == .agy else { return label }
        var bare = label
            .replacingOccurrences(of: " (agy)", with: "")
            .replacingOccurrences(of: "agy · ", with: "")
            .replacingOccurrences(of: "agy ", with: "")
            .trimmed
        while bare.hasPrefix("·") { bare = String(bare.dropFirst()).trimmed }
        return bare.isEmpty ? "agy" : "agy · " + bare
    }
}

public struct DevRepo: Decodable, Sendable, Hashable, Identifiable {
    public var id: String
    public var name: String
    public var path: String
    public var host: String?
    public var branch: String?
    public var dirtyCount: Int?
    public var remote: String?
    public init(id: String, name: String, path: String, host: String? = nil, branch: String? = nil, dirtyCount: Int? = nil, remote: String? = nil) {
        self.id = id; self.name = name; self.path = path; self.host = host; self.branch = branch; self.dirtyCount = dirtyCount; self.remote = remote
    }
}

public struct DevProject: Codable, Sendable, Hashable, Identifiable {
    public struct Roles: Codable, Sendable, Hashable {
        public var coordinator: String
        public var ui: [String]
        public var backend: [String]
        public var review: [String]
        public var other: [String]?
        public init(coordinator: String, ui: [String], backend: [String], review: [String], other: [String]? = nil) {
            self.coordinator = coordinator; self.ui = ui; self.backend = backend; self.review = review; self.other = other
        }
    }
    public var id: String
    public var name: String
    public var aliases: [String]?
    public var host: String
    public var folder: String?
    public var repos: [String]
    public var primaryRepo: String
    public var roles: Roles
    public var orchestration: String
    public var worktree: Bool
    public var testCommand: String?
    public var notes: String?
    public var mainSessionId: String?
    public var createdAt: String?
    public var updatedAt: String?
    public var sessionCount: Int?
    public var activeCount: Int?

    public init(id: String, name: String, aliases: [String]? = nil, host: String, folder: String? = nil, repos: [String],
                primaryRepo: String, roles: Roles, orchestration: String = "visible", worktree: Bool = true,
                testCommand: String? = nil, notes: String? = nil, mainSessionId: String? = nil) {
        self.id = id; self.name = name; self.aliases = aliases; self.host = host; self.folder = folder; self.repos = repos
        self.primaryRepo = primaryRepo; self.roles = roles; self.orchestration = orchestration; self.worktree = worktree
        self.testCommand = testCommand; self.notes = notes; self.mainSessionId = mainSessionId
    }

    public var orchestrationLabel: String {
        switch orchestration {
        case "background": "하위 세션 백그라운드"
        case "off": "오케스트레이션 끔"
        default: "하위 세션 보이게"
        }
    }
    public var repoNames: [String] { repos.map { ($0 as NSString).lastPathComponent } }
}

public struct DevPRBadge: Decodable, Sendable, Hashable {
    public var number: Int
    public var state: String
    public var checks: String?
    public var url: String?

    public init(number: Int, state: String, checks: String? = nil, url: String? = nil) {
        self.number = number
        self.state = state
        self.checks = checks
        self.url = url
    }
}

public struct DevSession: Decodable, Sendable, Hashable, Identifiable {
    public var id: String
    public var host: String
    public var source: String
    public var title: String
    public var repoName: String
    public var repoPath: String
    public var repoRemote: String?
    public var branch: String?
    public var model: String
    public var participants: [String]
    public var status: String
    public var updatedAt: Date
    public var createdAt: Date?
    public var turnCount: Int
    public var lastLine: String
    public var parentId: String?
    public var worktree: Bool?
    public var pr: DevPRBadge?
    public var unreadMessages: Int?
    public var waiting: DevWaiting?
    public var openAsks: Int?
    public var latestAsk: DevOwnerAsk?
    public var ownerAsks: [DevOwnerAsk]?
    public var deletable: Bool?
    public var approvalMode: String?
    public var effort: String?
    public var copyOf: String?
    public var remoteUrl: String?
    public var clearedAt: Date?
    public var queue: [DevQueuedMessage]?
    public var lastTurnStatus: String?
    public var backgroundTasks: Int?
    public var resumable: Bool?
    public var usageLimit: DevUsageLimitState?
    public var orchestration: DevOrchestrationSummary?
    public var confined: Bool?
    public var issueRef: DevIssueRef?
    public var fanoutId: String?
    public var fanout: DevFanoutSummary?
    public var statusNote: String?
    public var projectId: String?
    public var background: Bool?
    public var projectMain: Bool?
    public var live: LiveView?
    public var autoOrchestrate: Bool?
    public var recommendedTeam: DevOrchestrationTeam?

    // detail only
    public var turns: [DevTurn]?
    public var firstIndex: Int?
    public var hasMore: Bool?
    public var gitStatus: String?
    public var gitDiffStat: String?
    public var streamSeq: Int?
    public var subagents: [DevSubagent]?
    public var collab: DevCollab?
    public var plugins: DevRepoPlugins?
    public var attach: DevSessionAttachInfo?

    public var isRunning: Bool { status == "running" || status == "reviewing" }
    public var isBusy: Bool { isRunning || collab?.isRunning == true }
    public var asksEverything: Bool { approvalMode == "ask" }
    public var isPlanMode: Bool { approvalMode == "plan" }
    public var isAutoOrchestrateEnabled: Bool { parentId == nil && (autoOrchestrate ?? true) }
    public var willCopyDesktop: Bool { copyOf == nil && clearedAt == nil && (source == "claude-code" || source == "antigravity") }
    public var remoteControlURL: URL? {
        guard let s = remoteUrl, s.hasPrefix("https://claude.ai/code/session_") else { return nil }
        return URL(string: s)
    }
    public var contextFill: (used: Int, window: Int)? {
        guard let u = turns?.last(where: { $0.usage?.contextTokens != nil && (clearedAt == nil || $0.at > clearedAt!) })?.usage,
              let used = u.contextTokens else { return nil }
        let window = u.contextWindow ?? 200_000
        return window > 0 ? (used, window) : nil
    }
    public var vendor: Vendor {
        switch source {
        case "codex": .codex
        case "antigravity": .agy
        case "claude-code": .claude
        case "studio": Vendor.of(model: model)
        default: Vendor.from(providerId: source) ?? Vendor.of(model: model)
        }
    }
    public var sourceLabel: String {
        switch source {
        case "claude-code": "Claude Code"
        case "codex": "Codex"
        case "antigravity": "Antigravity"
        case "studio": "AX 스튜디오"
        default: Vendor.from(providerId: source)?.label ?? "AX 스튜디오"
        }
    }
    public var displayLine: String {
        let t = lastLine.replacingOccurrences(of: #"</?[A-Za-z][\w-]*(?:\s[^<>]*)?>"#, with: " ", options: .regularExpression)
            .replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression).trimmed
        if t.isEmpty { return "대화 \(turnCount)개" }
        if t.hasPrefix("[Subagent hand-back]") || lastLine.hasPrefix("<agent-message") { return "하위 에이전트 결과를 받았어요" }
        if t.hasPrefix("{") || t.hasPrefix("[") {
            if let d = t.data(using: .utf8), let v = try? JSONDecoder().decode(JSONValue.self, from: d) {
                for k in ["summary", "message", "text", "title", "result"] { if let s = Self.firstString(v, key: k) { return s } }
            }
            return "구조화된 결과를 돌려줬어요"
        }
        return t.replacingOccurrences(of: "**", with: "").replacingOccurrences(of: "`", with: "")
            .replacingOccurrences(of: "^#+\\s*", with: "", options: .regularExpression)
            .replacingOccurrences(of: #"\[([^\]]+)\]\([^)\s]+\)"#, with: "$1", options: .regularExpression)
    }

    static func firstString(_ v: JSONValue, key: String) -> String? {
        switch v {
        case .object(let o):
            if let s = o[key]?.nonEmptyString { return s }
            for x in o.values { if let s = firstString(x, key: key) { return s } }
        case .array(let a):
            for x in a { if let s = firstString(x, key: key) { return s } }
        default: break
        }
        return nil
    }

    public var activityStatus: (status: String, waitingLine: String?) {
        if let w = waiting { return ("waiting", w.shortLine) }
        return isBusy ? ("running", nil) : (status == "error" ? "error" : "done", nil)
    }

    public var isMirrored: Bool { source != "studio" }
    public var canStop: Bool { isBusy && !isMirrored }

    public func phaseLabel(now: Date = .now) -> String {
        let p = phase(now: now)
        if p == .working && isMirrored { return "데스크톱에서 작업 중" }
        if p == .waitingOnWork, let n = backgroundTasks, n > 0 { return "백그라운드 작업 \(n)개 진행 중" }
        if p == .rateLimited, let ul = usageLimit { return ul.compactLabel(now: now) }
        if resumable == true && p != .working && p != .needsYou { return "중단됨 · 재개 가능" }
        return p.label
    }

    public static let staleMirroredRunningAge: TimeInterval = 6 * 3600

    public func isStaleMirroredRunning(now: Date = .now) -> Bool {
        isMirrored && isRunning && collab?.isRunning != true && waiting == nil
            && updatedAt > .distantPast && now.timeIntervalSince(updatedAt) > Self.staleMirroredRunningAge
    }

    public func isActivelyBusy(now: Date = .now) -> Bool { isBusy && !isStaleMirroredRunning(now: now) }

    public var openAskCount: Int {
        if let n = openAsks, n > 0 { return n }
        if latestAsk?.isPending == true { return 1 }
        if waiting?.isOwnerAsk == true { return max(1, waiting?.count ?? 1) }
        return 0
    }

    public func isWorkingLike(now: Date = .now) -> Bool {
        let p = phase(now: now)
        return p == .working || p == .waitingOnWork || p == .rateLimited || isActivelyBusy(now: now)
    }
    public var isWorkingLike: Bool { isWorkingLike(now: .now) }

    public func phase(now: Date = .now) -> DevPhase {
        if waiting != nil || openAskCount > 0 || collab?.status == "needs_owner" { return .needsYou }
        if isActivelyBusy(now: now) { return .working }
        if usageLimit != nil { return .rateLimited }
        if let n = backgroundTasks, n > 0 { return .waitingOnWork }
        if status == "error" || lastTurnStatus == "error" { return .failed }
        return .idle
    }

    public var loadedUsageTotals: (input: Int, output: Int, cacheRead: Int, costUsd: Double, estKrw: Double, turnsWithUsage: Int)? {
        guard let turns else { return nil }
        var inp = 0, out = 0, cr = 0, count = 0, usd = 0.0, krw = 0.0
        for u in turns.compactMap(\.usage) {
            let ti = u.inputTokens ?? 0, to = u.outputTokens ?? 0
            if ti > 0 || to > 0 || (u.costUsd ?? 0) > 0 || (u.estKrw ?? 0) > 0 {
                inp += ti; out += to; cr += u.cacheReadTokens ?? 0
                usd += u.costUsd ?? 0; krw += u.estKrw ?? 0; count += 1
            }
        }
        return count > 0 ? (inp, out, cr, usd, krw, count) : nil
    }

    public var repoKey: String { repoRemote ?? (repoName.isEmpty ? "기타" : repoName) }

    enum CodingKeys: String, CodingKey {
        case id, host, source, title, repoName, repoPath, repoRemote, branch, model, participants, status, updatedAt, createdAt, turnCount
        case lastLine, parentId, worktree, pr, unreadMessages, waiting, openAsks, latestAsk, ownerAsks, deletable, approvalMode, effort, copyOf, remoteUrl, clearedAt, queue, lastTurnStatus, backgroundTasks
        case resumable, usageLimit, orchestration, confined, issueRef, fanoutId, fanout, statusNote, projectId, background, live, projectMain
        case autoOrchestrate, recommendedTeam
        case turns, firstIndex, hasMore, gitStatus, gitDiffStat, streamSeq, subagents, collab, plugins, attach
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        host = c.decodeString(.host, default: "server"); source = c.decodeString(.source, default: "studio")
        title = c.decodeString(.title, default: "개발 세션"); repoName = c.decodeString(.repoName); repoPath = c.decodeString(.repoPath)
        repoRemote = c.decodeLossy(.repoRemote); branch = c.decodeLossy(.branch)
        model = c.decodeString(.model, default: "claude:opus"); participants = c.decodeLossy(.participants, default: [model])
        status = c.decodeString(.status, default: "idle"); updatedAt = c.decodeLossy(.updatedAt, default: .distantPast)
        createdAt = c.decodeLossy(.createdAt); turnCount = c.decodeInt(.turnCount); lastLine = c.decodeString(.lastLine)
        parentId = c.decodeLossy(.parentId); worktree = c.decodeLossy(.worktree); pr = c.decodeLossy(.pr)
        unreadMessages = c.decodeLossy(.unreadMessages); waiting = c.decodeLossy(.waiting); openAsks = c.decodeLossy(.openAsks)
        latestAsk = c.decodeLossy(.latestAsk); ownerAsks = c.decodeLossy(.ownerAsks); deletable = c.decodeLossy(.deletable)
        approvalMode = c.decodeLossy(.approvalMode); effort = c.decodeLossy(.effort); copyOf = c.decodeLossy(.copyOf)
        remoteUrl = c.decodeLossy(.remoteUrl); clearedAt = c.decodeLossy(.clearedAt); queue = c.decodeLossy(.queue)
        lastTurnStatus = c.decodeLossy(.lastTurnStatus); backgroundTasks = c.decodeLossy(.backgroundTasks)
        resumable = c.decodeLossy(.resumable); usageLimit = c.decodeLossy(.usageLimit); orchestration = c.decodeLossy(.orchestration)
        confined = c.decodeLossy(.confined); issueRef = c.decodeLossy(.issueRef); fanoutId = c.decodeLossy(.fanoutId)
        fanout = c.decodeLossy(.fanout); statusNote = c.decodeLossy(.statusNote); projectId = c.decodeLossy(.projectId)
        background = c.decodeLossy(.background); live = c.decodeLossy(.live); projectMain = c.decodeLossy(.projectMain)
        autoOrchestrate = c.decodeLossy(.autoOrchestrate); recommendedTeam = c.decodeLossy(.recommendedTeam)
        turns = c.decodeLossy(.turns); firstIndex = c.decodeLossy(.firstIndex); hasMore = c.decodeLossy(.hasMore)
        gitStatus = c.decodeLossy(.gitStatus); gitDiffStat = c.decodeLossy(.gitDiffStat); streamSeq = c.decodeLossy(.streamSeq)
        subagents = c.decodeLossy(.subagents); collab = c.decodeLossy(.collab); plugins = c.decodeLossy(.plugins); attach = c.decodeLossy(.attach)
    }
}

public enum DevPhase: String, Sendable, Hashable, CaseIterable {
    case needsYou, working, waitingOnWork, rateLimited, failed, idle
    public var label: String {
        switch self {
        case .needsYou: "확인 필요"
        case .working: "작업 중"
        case .waitingOnWork: "결과 기다리는 중"
        case .rateLimited: "한도 대기 중"
        case .failed: "오류로 멈춤"
        case .idle: "쉬는 중"
        }
    }
    public var isLive: Bool { self == .needsYou || self == .working || self == .waitingOnWork || self == .rateLimited }
}

public struct DevUsageLimitState: Codable, Sendable, Hashable {
    public var vendor: Vendor
    public var model: String
    public var kind: String
    public var reason: String
    public var hitAt: Date?
    public var resetsAt: Date?
    public var autoContinue: Bool
    public var attempts: Int
    public var maxAttempts: Int
    public var fallbackModel: String?
    public var fallbackReason: String?

    public init(vendor: Vendor, model: String, kind: String = "quota", reason: String = "", hitAt: Date? = nil, resetsAt: Date? = nil,
                autoContinue: Bool = true, attempts: Int = 0, maxAttempts: Int = 3, fallbackModel: String? = nil, fallbackReason: String? = nil) {
        self.vendor = vendor; self.model = model; self.kind = kind; self.reason = reason; self.hitAt = hitAt; self.resetsAt = resetsAt
        self.autoContinue = autoContinue; self.attempts = attempts; self.maxAttempts = maxAttempts; self.fallbackModel = fallbackModel; self.fallbackReason = fallbackReason
    }

    enum CodingKeys: String, CodingKey { case vendor, model, kind, reason, hitAt, resetsAt, autoContinue, attempts, maxAttempts, fallbackModel, fallbackReason }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        vendor = c.decodeLossy(.vendor, default: .claude); model = c.decodeString(.model); kind = c.decodeString(.kind, default: "quota")
        reason = c.decodeString(.reason); hitAt = c.decodeLossy(.hitAt); resetsAt = c.decodeLossy(.resetsAt)
        autoContinue = c.decodeBool(.autoContinue); attempts = c.decodeInt(.attempts); maxAttempts = c.decodeInt(.maxAttempts, default: 3)
        fallbackModel = c.decodeLossy(.fallbackModel); fallbackReason = c.decodeLossy(.fallbackReason)
    }

    public var isQuota: Bool { kind == "quota" }
    public func remainingSeconds(now: Date = .now) -> TimeInterval? { resetsAt.map { max(0, $0.timeIntervalSince(now)) } }
    public func compactLabel(now: Date = .now) -> String {
        guard let sec = remainingSeconds(now: now) else { return "한도 대기 중" }
        if sec < 60 { return autoContinue ? "곧 자동 재개" : "한도 해제됨" }
        let mins = Int((sec / 60).rounded(.up))
        if mins < 60 { return "한도 대기 · \(mins)분 후" }
        let h = mins / 60, m = mins % 60
        return m > 0 ? "한도 대기 · \(h)시간 \(m)분 후" : "한도 대기 · \(h)시간 후"
    }
}

public struct DevOrchestrationTask: Codable, Sendable, Hashable, Identifiable {
    public var id: String
    public var title: String
    public var status: String
    public var attempts: Int
    public var maxAttempts: Int
    public var deps: [String]
    public var workerSessionId: String?
    public var branch: String?
    public var model: String?
    public var error: String?
    /// Host the server moved this worker to (nil: it runs where the coordinator does, or an older server).
    public var offloadedTo: String?

    public init(id: String, title: String, status: String, attempts: Int = 0, maxAttempts: Int = 3, deps: [String] = [],
                workerSessionId: String? = nil, branch: String? = nil, model: String? = nil, error: String? = nil,
                offloadedTo: String? = nil) {
        self.id = id; self.title = title; self.status = status; self.attempts = attempts; self.maxAttempts = maxAttempts
        self.deps = deps; self.workerSessionId = workerSessionId; self.branch = branch; self.model = model; self.error = error
        self.offloadedTo = offloadedTo
    }

    enum CodingKeys: String, CodingKey { case id, title, status, attempts, maxAttempts, deps, workerSessionId, branch, model, error, offloadedTo }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = c.decodeString(.id); title = c.decodeString(.title)
        status = (c.decodeLossy(.status) as String?)?.nonEmptyTrimmed ?? "pending"
        attempts = c.decodeInt(.attempts); maxAttempts = c.decodeInt(.maxAttempts, default: 3)
        deps = c.decodeLossy(.deps, default: []); workerSessionId = c.decodeLossy(.workerSessionId)
        branch = c.decodeLossy(.branch); model = c.decodeLossy(.model); error = c.decodeLossy(.error)
        offloadedTo = c.decodeLossy(.offloadedTo)
    }

    public var isCompleted: Bool { status == "completed" }
    public var isActive: Bool { status == "dispatched" || status == "ready" }
    public var isFailed: Bool { status == "failed" }
    public var isBlocked: Bool { status == "blocked" }
    public var hasRetries: Bool { attempts > 0 }
    public var normalizedWorkerSessionId: String? { workerSessionId?.nonEmptyTrimmed }
    /// Non-empty trimmed id of the host this task was offloaded to.
    public var offloadedHostId: String? { offloadedTo?.nonEmptyTrimmed }

    public var statusLabel: String {
        switch status {
        case "pending": "대기"
        case "ready": "준비"
        case "dispatched": "실행 중"
        case "completed": "완료"
        case "failed": "실패"
        case "blocked": "차단"
        default: status
        }
    }
    public var statusIcon: String {
        switch status {
        case "completed": "checkmark.circle.fill"
        case "dispatched": "bolt.circle.fill"
        case "ready": "play.circle"
        case "failed": "xmark.circle.fill"
        case "blocked": "hand.raised.circle.fill"
        default: "clock"
        }
    }
    public var retryLabel: String? {
        guard attempts > 0 else { return nil }
        let count = maxAttempts > 0 ? "\(attempts)/\(maxAttempts)" : "\(attempts)"
        return status == "failed" ? "실패 \(count)" : "재시도 \(count)"
    }
    public var depsLabel: String? {
        let cleaned = deps.compactMap(\.nonEmptyTrimmed)
        return cleaned.isEmpty ? nil : "의존: \(cleaned.joined(separator: ", "))"
    }
}

public struct DevOrchestrationSummary: Codable, Sendable, Hashable {
    public var runId: String
    public var objective: String
    public var status: String
    public var total: Int
    public var done: Int
    public var active: Int
    public var failed: Int
    public var blocked: Int
    public var tasks: [DevOrchestrationTask]

    public init(runId: String, objective: String, status: String, total: Int, done: Int, active: Int, failed: Int, blocked: Int, tasks: [DevOrchestrationTask] = []) {
        self.runId = runId; self.objective = objective; self.status = status; self.total = total; self.done = done
        self.active = active; self.failed = failed; self.blocked = blocked; self.tasks = tasks
    }

    enum CodingKeys: String, CodingKey { case runId, objective, status, total, done, active, failed, blocked, tasks }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        runId = c.decodeString(.runId); objective = c.decodeString(.objective); status = c.decodeString(.status, default: "running")
        total = c.decodeInt(.total); done = c.decodeInt(.done); active = c.decodeInt(.active)
        failed = c.decodeInt(.failed); blocked = c.decodeInt(.blocked); tasks = c.decodeLossy(.tasks, default: [])
    }

    public var isRunning: Bool { status == "running" }
    public var progress: Double { total > 0 ? Double(done) / Double(total) : 0 }
    public var statusLabel: String {
        switch status {
        case "running": "진행 중"
        case "completed": "완료"
        case "failed": "실패 있음"
        case "stopped": "중단됨"
        default: status
        }
    }
}

public struct DevWaiting: Codable, Sendable, Hashable {
    public var kind: String
    public var id: String
    public var title: String
    public var count: Int
    public var since: Date?
    public var isProposal: Bool { kind == "proposal" }
    public var isOwnerAsk: Bool { kind == "owner_ask" }
    public init(kind: String, id: String, title: String, count: Int = 1, since: Date? = nil) {
        self.kind = kind; self.id = id; self.title = title; self.count = count; self.since = since
    }
    enum CodingKeys: String, CodingKey { case kind, id, title, count, since }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        kind = c.decodeString(.kind, default: "permission"); id = c.decodeString(.id); title = c.decodeString(.title)
        count = c.decodeInt(.count, default: 1); since = c.decodeLossy(.since)
    }
    public var shortLine: String {
        let t = title.replacingOccurrences(of: "\\s+", with: " ", options: .regularExpression).trimmingCharacters(in: .whitespaces)
        let cut = t.count > 60 ? String(t.prefix(59)) + "…" : t
        let line = isProposal ? "하위 세션 제안: " + cut : isOwnerAsk ? "질문: " + cut : cut
        return count > 1 ? line + " 외 \(count - 1)건" : line
    }
}

public struct DevOwnerAsk: Codable, Sendable, Hashable, Identifiable {
    public var id: String
    public var question: String
    public var options: [String]?
    public var allowText: Bool?
    public var urgent: Bool?
    public var state: String
    public var answer: String?
    public var choice: String?
    public var sessionId: String?
    public var askerTitle: String?
    public var parentSessionId: String?
    public var parentTitle: String?
    public var host: String?
    public var model: String?
    public var at: Date?
    public var answeredAt: Date?
    public var expiresAt: Date?

    public var isPending: Bool { state == "pending" }
    public var isAnswered: Bool { state == "answered" }
    public var isExpired: Bool { state == "expired" }
    public var allowsFreeText: Bool { allowText ?? true }
    public var resolvedAnswer: String? { answer?.nonEmptyTrimmed ?? choice?.nonEmptyTrimmed }
    public var isFromChild: Bool { parentSessionId?.isEmpty == false && sessionId != parentSessionId }

    public init(id: String, question: String, options: [String]? = nil, allowText: Bool? = true, urgent: Bool? = false,
                state: String = "pending", answer: String? = nil, choice: String? = nil, sessionId: String? = nil,
                askerTitle: String? = nil, parentSessionId: String? = nil, parentTitle: String? = nil, host: String? = nil,
                model: String? = nil, at: Date? = .now, answeredAt: Date? = nil, expiresAt: Date? = nil) {
        self.id = id; self.question = question; self.options = options; self.allowText = allowText
        self.urgent = urgent; self.state = state; self.answer = answer; self.choice = choice
        self.sessionId = sessionId; self.askerTitle = askerTitle; self.parentSessionId = parentSessionId
        self.parentTitle = parentTitle; self.host = host; self.model = model
        self.at = at; self.answeredAt = answeredAt; self.expiresAt = expiresAt
    }

    enum CodingKeys: String, CodingKey {
        case id, question, options, allowText, urgent, state, answer, choice
        case sessionId, askerTitle, parentSessionId, parentTitle, host, model, at, answeredAt, expiresAt
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        question = c.decodeString(.question)
        options = (c.decodeLossy(.options) as [String]?)?.compactMap(\.nonEmptyTrimmed)
        allowText = c.decodeLossy(.allowText); urgent = c.decodeLossy(.urgent)
        state = c.decodeString(.state, default: "pending"); answer = c.decodeLossy(.answer); choice = c.decodeLossy(.choice)
        sessionId = c.decodeLossy(.sessionId); askerTitle = c.decodeLossy(.askerTitle)
        parentSessionId = c.decodeLossy(.parentSessionId); parentTitle = c.decodeLossy(.parentTitle)
        host = c.decodeLossy(.host); model = c.decodeLossy(.model)
        at = c.decodeDate(.at); answeredAt = c.decodeDate(.answeredAt); expiresAt = c.decodeDate(.expiresAt)
    }
}

public struct DevOpenAsksResponse: Decodable, Sendable {
    public var asks: [DevOwnerAsk]?
    public var models: [DevModel]?
    enum CodingKeys: String, CodingKey { case asks, models }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        asks = c.decodeLossy(.asks); models = c.decodeLossy(.models)
    }
}

public struct DevRepoCommandSummary: Codable, Sendable, Hashable, Identifiable {
    public var name: String; public var description: String; public var argsHint: String?; public var model: String?; public var readOnly: Bool?
    public var id: String { name }
}

public struct DevRepoSkillSummary: Codable, Sendable, Hashable, Identifiable {
    public var name: String; public var description: String; public var file: String
    public var id: String { name }
}

public struct DevRepoPlugins: Codable, Sendable, Hashable {
    public var name: String?
    public var description: String?
    public var commands: [DevRepoCommandSummary]
    public var skills: [DevRepoSkillSummary]
    enum CodingKeys: String, CodingKey { case name, description, commands, skills }
    public init(name: String? = nil, description: String? = nil, commands: [DevRepoCommandSummary] = [], skills: [DevRepoSkillSummary] = []) {
        self.name = name; self.description = description; self.commands = commands; self.skills = skills
    }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        name = c.decodeLossy(.name); description = c.decodeLossy(.description)
        commands = c.decodeLossy(.commands, default: []); skills = c.decodeLossy(.skills, default: [])
    }
}

public struct DevRateLimitWindowReading: Codable, Sendable, Hashable {
    public var utilization: Double
    public var resetsAt: Date?
    public var estimated: Bool?
    public var resetsAtDate: Date? { resetsAt }
    public var usedPercent: Double { (min(1, max(0, utilization)) * 100).rounded() }

    public init(utilization: Double, resetsAt: Date? = nil, estimated: Bool? = nil) {
        self.utilization = utilization; self.resetsAt = resetsAt; self.estimated = estimated
    }
    public init(utilization: Double, resetsAt epochSeconds: Double, estimated: Bool? = nil) {
        self.utilization = utilization
        self.resetsAt = Date(timeIntervalSince1970: epochSeconds > 1e12 ? epochSeconds / 1000.0 : epochSeconds)
        self.estimated = estimated
    }

    enum CodingKeys: String, CodingKey { case utilization, usedPercent, resetsAt, estimated }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        if let u: Double = c.decodeLossy(.utilization), u.isFinite { utilization = u }
        else if let p: Double = c.decodeLossy(.usedPercent), p.isFinite { utilization = p / 100.0 }
        else {
            throw DecodingError.dataCorrupted(.init(codingPath: c.codingPath, debugDescription: "Missing finite utilization or usedPercent in rate_limit window"))
        }
        resetsAt = c.decodeEpochOrISODate(.resetsAt)
        estimated = c.decodeLossy(.estimated)
    }
    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(utilization, forKey: .utilization)
        try c.encodeIfPresent(resetsAt?.timeIntervalSince1970, forKey: .resetsAt)
        try c.encodeIfPresent(estimated, forKey: .estimated)
    }
}

public struct DevLiveRateLimitReading: Codable, Sendable, Hashable {
    public var vendor: Vendor
    public var rawVendor: String?
    public var account: String?
    public var status: String?
    public var fiveHour: DevRateLimitWindowReading?
    public var sevenDay: DevRateLimitWindowReading?
    public var at: Date?
    public var receivedAt: Date?

    public var key: String { "\(vendor.rawValue):\((account ?? "").trimmed.lowercased())" }

    public init(vendor: Vendor, account: String? = nil, status: String? = nil, fiveHour: DevRateLimitWindowReading? = nil,
                sevenDay: DevRateLimitWindowReading? = nil, at: Date? = .now, rawVendor: String? = nil, receivedAt: Date? = nil) {
        self.vendor = vendor; self.rawVendor = rawVendor; self.account = account; self.status = status
        self.fiveHour = fiveHour; self.sevenDay = sevenDay; self.at = at; self.receivedAt = receivedAt
    }

    enum CodingKeys: String, CodingKey { case vendor, account, status, fiveHour, sevenDay, at }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        guard let raw = (c.decodeLossy(.vendor) as String?)?.nonEmptyTrimmed else {
            throw DecodingError.dataCorruptedError(forKey: .vendor, in: c, debugDescription: "Missing non-empty vendor in rate_limit reading")
        }
        rawVendor = raw
        guard let resolved = Vendor(rawValue: raw.lowercased()) ?? Vendor.from(providerId: raw) ?? Vendor.from(modelName: raw) else {
            throw DecodingError.dataCorruptedError(forKey: .vendor, in: c, debugDescription: "Unsupported vendor '\(raw)' in rate_limit reading")
        }
        vendor = resolved
        account = (c.decodeLossy(.account) as String?)?.trimmed
        status = (c.decodeLossy(.status) as String?)?.trimmed
        fiveHour = c.decodeLossy(.fiveHour); sevenDay = c.decodeLossy(.sevenDay); at = c.decodeEpochOrISODate(.at)
        guard fiveHour != nil || sevenDay != nil || (status?.isEmpty == false) else {
            throw DecodingError.dataCorrupted(.init(codingPath: c.codingPath, debugDescription: "rate_limit reading has neither window nor status"))
        }
    }
    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(rawVendor ?? vendor.rawValue, forKey: .vendor)
        try c.encodeIfPresent(account, forKey: .account); try c.encodeIfPresent(status, forKey: .status)
        try c.encodeIfPresent(fiveHour, forKey: .fiveHour); try c.encodeIfPresent(sevenDay, forKey: .sevenDay)
        try c.encodeIfPresent(at?.timeIntervalSince1970, forKey: .at)
    }
}

public struct DevQueuedMessage: Codable, Sendable, Hashable, Identifiable {
    public var id: String; public var text: String; public var images: [String]?; public var targets: [String]?
    public var mode: String?; public var model: String?; public var at: Date?
    public var isLocal: Bool { id.hasPrefix("local-") }
    public init(id: String, text: String, images: [String]? = nil, targets: [String]? = nil, mode: String? = nil, model: String? = nil, at: Date? = .now) {
        self.id = id; self.text = text; self.images = images; self.targets = targets; self.mode = mode; self.model = model; self.at = at
    }
    enum CodingKeys: String, CodingKey { case id, text, images, targets, mode, model, at }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id); text = c.decodeString(.text)
        images = c.decodeLossy(.images); targets = c.decodeLossy(.targets); mode = c.decodeLossy(.mode); model = c.decodeLossy(.model); at = c.decodeLossy(.at)
    }
}

public struct DevInstructions: Decodable, Sendable, Hashable {
    public struct File: Decodable, Sendable, Hashable, Identifiable {
        public var vendor: String; public var scope: String; public var label: String; public var path: String; public var content: String; public var truncated: Bool?
        public var id: String { "\(vendor):\(scope):\(path):\(label)" }
        public var scopeLabel: String {
            switch scope {
            case "user": "사용자"
            case "project": "프로젝트"
            case "ancestor": "상위 폴더"
            case "memory": "메모리"
            case "config": "설정"
            case "harness": "하네스"
            case "brief": "브리프"
            default: scope
            }
        }
        enum CodingKeys: String, CodingKey { case vendor, scope, label, path, content, truncated }
        public init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            vendor = c.decodeString(.vendor, default: "all"); scope = c.decodeString(.scope, default: "project")
            label = c.decodeString(.label, default: "지침"); path = c.decodeString(.path)
            content = c.decodeString(.content); truncated = c.decodeLossy(.truncated)
        }
    }
    public var cwd: String
    public var files: [File]
    public var notes: [String]
    public var groups: [(vendor: String, title: String, files: [File])] {
        let order = Vendor.allCases.filter { $0 != .gemini }.map(\.rawValue) + ["all"]
        let known = Set(order)
        let norm = files.map { f -> (key: String, file: File) in
            let k = f.vendor.trimmed.lowercased()
            return (Vendor.devHost(for: k)?.rawValue ?? k, f)
        }
        let others = Set(norm.map(\.key)).subtracting(known).sorted()
        return (order + others).compactMap { v in
            let f = norm.filter { $0.key == v }.map(\.file)
            guard let first = f.first else { return nil }
            return (v, known.contains(v) ? Self.title(v) : first.vendor.trimmed, f)
        }
    }
    public static func title(_ vendor: String) -> String {
        let key = vendor.trimmed.lowercased()
        return key == "all" ? "AX 하네스" : (Vendor.devHost(for: key)?.label ?? vendor)
    }
    enum CodingKeys: String, CodingKey { case cwd, files, notes }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        cwd = c.decodeString(.cwd); files = c.decodeLossy(.files, default: []); notes = c.decodeLossy(.notes, default: [])
    }
}

public struct DevCollab: Codable, Sendable, Hashable {
    public struct Step: Codable, Sendable, Hashable, Identifiable {
        public var stage: String; public var status: String; public var detail: String?; public var at: Date?
        public var id: String { stage }
    }
    public var kind: String; public var members: [String]; public var status: String; public var round: Int?
    public var stage: String?; public var steps: [Step]?; public var prUrl: String?; public var cardId: String?
    public var isRunning: Bool { status == "running" }

    public static func stageLabel(_ s: String) -> String {
        switch s {
        case "implement": "구현"
        case "review": "검수"
        case "fix": "수정"
        case "test": "테스트"
        case "commit": "커밋"
        case "pr": "PR"
        case "approval": "승인 대기"
        case "merged": "배포"
        case "discuss": "토론"
        case "summary": "결론"
        case "consult": "상담"
        default: s
        }
    }
}

public struct DevSubagent: Codable, Sendable, Hashable, Identifiable {
    public var id: String; public var title: String; public var model: String?; public var status: String?; public var turnCount: Int?; public var lastLine: String?
    public var isRunning: Bool { status == "running" }
}

public struct DevTool: Codable, Sendable, Hashable, Identifiable {
    public var id: String; public var name: String; public var summary: String; public var input: String?
    public var output: String?; public var status: String; public var truncated: Bool?; public var textAt: Int?; public var diff: String?
    public var isEdit: Bool { symbol == "pencil.line" || (diff?.isEmpty == false) }
    public var symbol: String {
        let n = name.lowercased()
        let map: [([String], String)] = [
            (["read", "view", "cat"], "doc.text.magnifyingglass"),
            (["edit", "write", "patch", "apply"], "pencil.line"),
            (["bash", "shell", "exec", "command"], "terminal"),
            (["grep", "glob", "search", "find"], "magnifyingglass"),
            (["web", "fetch", "browser"], "globe"),
            (["todo", "plan"], "checklist"),
            (["agent", "task"], "person.2"),
        ]
        return map.first { $0.0.contains(where: n.contains) }?.1 ?? "wrench.and.screwdriver"
    }
}

public struct DevImageRef: Codable, Sendable, Hashable, Identifiable {
    public var id: String; public var url: String; public var name: String?; public var contentType: String?
    public var size: Int?; public var kind: String?; public var localData: Data?

    public init(id: String, url: String, name: String? = nil, contentType: String? = nil, size: Int? = nil, kind: String? = nil, localData: Data? = nil) {
        self.id = id; self.url = url; self.name = name; self.contentType = contentType; self.size = size; self.kind = kind; self.localData = localData
    }

    enum CodingKeys: String, CodingKey { case id, url, name, contentType, size, kind }
    public init(from decoder: Decoder) throws {
        if let raw = try? decoder.singleValueContainer().decode(String.self) {
            let t = raw.trimmed, last = (t as NSString).lastPathComponent
            self.init(id: t, url: t, name: last.isEmpty ? nil : last); return
        }
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.init(id: c.decodeString(.id, default: UUID().uuidString), url: c.decodeString(.url), name: c.decodeLossy(.name),
                  contentType: c.decodeLossy(.contentType), size: c.decodeLossy(.size), kind: c.decodeLossy(.kind))
    }
    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(id, forKey: .id); try c.encode(url, forKey: .url); try c.encodeIfPresent(name, forKey: .name)
        try c.encodeIfPresent(contentType, forKey: .contentType); try c.encodeIfPresent(size, forKey: .size); try c.encodeIfPresent(kind, forKey: .kind)
    }
}

public struct DevFrom: Codable, Sendable, Hashable { public var sessionId: String; public var title: String; public var host: String? }
public struct DevReview: Codable, Sendable, Hashable {
    public struct Issue: Codable, Sendable, Hashable { public var severity: String; public var file: String?; public var detail: String }
    public var verdict: String; public var summary: String; public var issues: [Issue]?
}
public struct DevUsage: Codable, Sendable, Hashable {
    public var inputTokens: Int?; public var outputTokens: Int?
    public var cacheReadTokens: Int?; public var cacheWriteTokens: Int?; public var reasoningTokens: Int?
    public var costUsd: Double?; public var estKrw: Double?; public var durationMs: Int?
    public var contextTokens: Int?; public var contextWindow: Int?; public var account: String?
    public var totalTokens: Int { (inputTokens ?? 0) + (outputTokens ?? 0) }
    public var cacheHitRate: Double? {
        guard let cr = cacheReadTokens, cr > 0 else { return nil }
        let denom = (inputTokens ?? 0) + cr
        return denom > 0 ? Double(cr) / Double(denom) : nil
    }
}

public enum DevTurnPart: Hashable, Sendable, Identifiable {
    case text(String, Int)
    case tools([DevTool])
    public var id: String {
        switch self {
        case .text(_, let at): "t\(at)"
        case .tools(let t): "c\(t.first?.id ?? "")"
        }
    }
}

public struct DevPermission: Codable, Sendable, Hashable, Identifiable {
    public var id: String; public var tool: String; public var title: String; public var detail: String?
    public var kind: String; public var state: String; public var forSession: Bool?; public var auto: Bool?; public var reason: String?
    public var isPending: Bool { state == "pending" }
    public var isAuto: Bool { auto == true && !isPending }
    public init(id: String, tool: String, title: String, detail: String? = nil, kind: String = "other", state: String = "pending",
                forSession: Bool? = nil, auto: Bool? = nil, reason: String? = nil) {
        self.id = id; self.tool = tool; self.title = title; self.detail = detail; self.kind = kind
        self.state = state; self.forSession = forSession; self.auto = auto; self.reason = reason
    }
    enum CodingKeys: String, CodingKey { case id, tool, title, detail, kind, state, forSession, auto, reason }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id); tool = c.decodeString(.tool, default: "tool"); title = c.decodeString(.title)
        detail = c.decodeLossy(.detail); kind = c.decodeString(.kind, default: "other"); state = c.decodeString(.state, default: "pending")
        forSession = c.decodeLossy(.forSession); auto = c.decodeLossy(.auto); reason = c.decodeLossy(.reason)
    }
}

public struct DevProposal: Codable, Sendable, Hashable, Identifiable {
    public var id: String; public var title: String; public var brief: String; public var model: String
    public var worktree: Bool; public var state: String; public var childId: String?; public var at: Date?
    public var isPending: Bool { state == "pending" }
    public init(id: String, title: String, brief: String, model: String, worktree: Bool = true, state: String = "pending", childId: String? = nil) {
        self.id = id; self.title = title; self.brief = brief; self.model = model; self.worktree = worktree; self.state = state; self.childId = childId
    }
    enum CodingKeys: String, CodingKey { case id, title, brief, model, worktree, state, childId, at }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id); title = c.decodeString(.title, default: "하위 세션")
        brief = c.decodeString(.brief); model = c.decodeString(.model, default: "claude:sonnet")
        worktree = c.decodeBool(.worktree, default: true); state = c.decodeString(.state, default: "pending")
        childId = c.decodeLossy(.childId); at = c.decodeLossy(.at)
    }
}

public struct DevTurn: Codable, Sendable, Hashable, Identifiable {
    public var id: String; public var role: String; public var model: String?; public var vendor: Vendor?
    public var text: String; public var at: Date; public var status: String?; public var diffStat: String?
    public var tools: [DevTool]?; public var images: [DevImageRef]?; public var attachments: [Attachment]?
    public var from: DevFrom?; public var review: DevReview?; public var usage: DevUsage?
    public var collabRole: String?; public var to: [String]?; public var permissions: [DevPermission]?
    public var pendingPermission: DevPermission? { permissions?.last(where: \.isPending) }
    public var proposals: [DevProposal]?; public var fromReport: Bool?; public var selfStarted: Bool?
    public var interrupted: Bool?; public var aborted: Bool?; public var ownerAsks: [DevOwnerAsk]?
    public var isRunning: Bool { status == "running" }
    public var resolvedVendor: Vendor { vendor ?? Vendor.of(model: model ?? "") }
    public var isLocal: Bool { id.hasPrefix("local-") }

    public var parts: [DevTurnPart]? {
        guard let tools, !tools.isEmpty, tools.contains(where: { $0.textAt != nil }) else { return nil }
        let total = text.utf16.count
        var out: [DevTurnPart] = [], pos = 0, bounds: [(u: Int, i: String.Index)] = [], u = 0
        for i in text.indices { bounds.append((u, i)); u += text[i].utf16.count }
        bounds.append((u, text.endIndex))
        func index(at off: Int) -> (Int, String.Index) { bounds.first { $0.u >= off } ?? (total, text.endIndex) }
        func addText(upTo end: Int) {
            let (eu, ei) = index(at: min(max(end, pos), total))
            guard eu > pos else { return }
            if let piece = String(text[index(at: pos).1..<ei]).nonEmptyTrimmed { out.append(.text(piece, pos)) }
            pos = eu
        }
        var group: [DevTool] = [], groupAt = -1
        for t in tools.enumerated().sorted(by: { ($0.element.textAt ?? 0, $0.offset) < ($1.element.textAt ?? 0, $1.offset) }).map(\.element) {
            let at = t.textAt ?? 0
            if at != groupAt, !group.isEmpty { out.append(.tools(group)); group = [] }
            if group.isEmpty { addText(upTo: at); groupAt = at }
            group.append(t)
        }
        if !group.isEmpty { out.append(.tools(group)) }
        addText(upTo: total)
        return out
    }

    public init(id: String, role: String, model: String? = nil, text: String, at: Date = .now, status: String? = nil,
                images: [DevImageRef]? = nil, attachments: [Attachment]? = nil) {
        self.id = id; self.role = role; self.model = model; self.text = text; self.at = at
        self.status = status; self.images = images; self.attachments = attachments
    }

    enum CodingKeys: String, CodingKey {
        case id, role, model, vendor, text, at, status, diffStat, tools, images, attachments, from, review, usage, collabRole, to, permissions, proposals, ownerAsks, fromReport, interrupted, aborted
        case selfStarted = "self"
    }
    private enum AltKeys: String, CodingKey { case agentStarted, files, artifacts }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = c.decodeString(.id, default: UUID().uuidString); role = c.decodeString(.role, default: "assistant")
        model = c.decodeLossy(.model); vendor = c.decodeLossy(.vendor); text = c.decodeString(.text)
        at = c.decodeLossy(.at, default: .now); status = c.decodeLossy(.status); diffStat = c.decodeLossy(.diffStat)
        tools = c.decodeLossy(.tools); images = c.decodeLossy(.images); attachments = c.decodeLossy(.attachments)
        from = c.decodeLossy(.from); review = c.decodeLossy(.review); usage = c.decodeLossy(.usage)
        collabRole = c.decodeLossy(.collabRole); to = c.decodeLossy(.to); permissions = c.decodeLossy(.permissions)
        proposals = c.decodeLossy(.proposals); ownerAsks = c.decodeLossy(.ownerAsks); fromReport = c.decodeLossy(.fromReport)
        interrupted = c.decodeLossy(.interrupted); aborted = c.decodeLossy(.aborted); selfStarted = c.decodeLossy(.selfStarted)
        if let alt = try? decoder.container(keyedBy: AltKeys.self) {
            if selfStarted == nil { selfStarted = alt.decodeLossy(.agentStarted) }
            if attachments == nil { attachments = alt.decodeLossy(.files) ?? alt.decodeLossy(.artifacts) }
        }
    }
}

public struct DevStudioList: Decodable, Sendable {
    public var hosts: [DevHost]; public var models: [DevModel]; public var repos: [DevRepo]; public var sessions: [DevSession]
    public var nextCursor: String?; public var total: Int?; public var counts: [String: Int]?; public var projects: [DevProject]?
    enum CodingKeys: String, CodingKey { case hosts, models, repos, sessions, nextCursor, total, counts, projects }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        hosts = c.decodeLossy(.hosts, default: [DevHost(id: "server", label: "서버 맥", online: true)])
        models = c.decodeLossy(.models, default: []); repos = c.decodeLossy(.repos, default: [])
        sessions = c.decodeLossy(.sessions, default: []); nextCursor = c.decodeLossy(.nextCursor)
        total = c.decodeLossy(.total); counts = c.decodeLossy(.counts); projects = c.decodeLossy(.projects)
    }
}

public struct DevOrchestrationTeam: Codable, Sendable, Hashable {
    public var coordinator: String; public var ui: [String]; public var backend: [String]; public var review: [String]
    public init(coordinator: String, ui: [String] = [], backend: [String] = [], review: [String] = []) {
        self.coordinator = coordinator; self.ui = ui; self.backend = backend; self.review = review
    }
    enum CodingKeys: String, CodingKey { case coordinator, ui, backend, review }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        coordinator = c.decodeString(.coordinator); ui = c.decodeLossy(.ui, default: [])
        backend = c.decodeLossy(.backend, default: []); review = c.decodeLossy(.review, default: [])
    }
}

public struct DevSessionDetail: Decodable, Sendable {
    public var session: DevSession?; public var models: [DevModel]?
    public var autoOrchestrate: Bool?; public var recommendedTeam: DevOrchestrationTeam?
    public var isAutoOrchestrateEnabled: Bool { (session?.parentId == nil) && (autoOrchestrate ?? session?.autoOrchestrate ?? true) }
    public init(session: DevSession? = nil, models: [DevModel]? = nil, autoOrchestrate: Bool? = nil, recommendedTeam: DevOrchestrationTeam? = nil) {
        self.session = session; self.models = models; self.autoOrchestrate = autoOrchestrate; self.recommendedTeam = recommendedTeam
    }
    enum CodingKeys: String, CodingKey { case session, models, autoOrchestrate, recommendedTeam }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        session = c.decodeLossy(.session); models = c.decodeLossy(.models)
        autoOrchestrate = c.decodeLossy(.autoOrchestrate); recommendedTeam = c.decodeLossy(.recommendedTeam)
    }
}

public struct DevDiff: Decodable, Sendable {
    public struct File: Decodable, Sendable, Hashable, Identifiable {
        public var path: String; public var status: String?; public var additions: Int?; public var deletions: Int?
        public var id: String { path }
    }
    public var stat: String?; public var files: [File]?; public var patch: String?; public var truncated: Bool?; public var git: DevGitStatus?
    enum CodingKeys: String, CodingKey { case stat, files, patch, truncated, git }
    public init(stat: String? = nil, files: [File]? = nil, patch: String? = nil, truncated: Bool? = nil, git: DevGitStatus? = nil) {
        self.stat = stat; self.files = files; self.patch = patch; self.truncated = truncated; self.git = git
    }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        stat = c.decodeLossy(.stat); files = c.decodeLossy(.files); patch = c.decodeLossy(.patch)
        truncated = c.decodeLossy(.truncated); git = c.decodeLossy(.git)
    }
}

public struct DevPR: Decodable, Sendable, Hashable, Identifiable {
    public struct Checks: Decodable, Sendable, Hashable {
        public struct Item: Decodable, Sendable, Hashable { public var name: String; public var state: String; public var url: String? }
        public var state: String; public var passed: Int?; public var failed: Int?; public var pending: Int?; public var items: [Item]?
    }
    public var number: Int; public var title: String; public var state: String; public var isDraft: Bool?; public var url: String
    public var headRefName: String?; public var baseRefName: String?; public var author: String?; public var reviewDecision: String?
    public var mergeable: String?; public var updatedAt: Date?; public var additions: Int?; public var deletions: Int?; public var checks: Checks?
    public var id: Int { number }
}

public struct DevPRList: Decodable, Sendable { public var prs: [DevPR] }

public struct DevSessionAttachInfo: Codable, Sendable, Hashable {
    public var cwd: String; public var vendor: Vendor; public var cliSessionId: String?; public var command: String; public var resumable: Bool
    public init(cwd: String, vendor: Vendor, cliSessionId: String? = nil, command: String, resumable: Bool = false) {
        self.cwd = cwd; self.vendor = vendor; self.cliSessionId = cliSessionId; self.command = command; self.resumable = resumable
    }
}

public struct DevPreview: Decodable, Sendable {
    public struct Simulator: Decodable, Sendable, Hashable, Identifiable {
        public var host: String; public var udid: String; public var name: String; public var runtime: String?; public var state: String?
        public var id: String { "\(host)/\(udid)" }
        public init(host: String, udid: String, name: String, runtime: String? = nil, state: String? = nil) {
            self.host = host; self.udid = udid; self.name = name; self.runtime = runtime; self.state = state
        }
    }
    public struct Web: Decodable, Sendable, Hashable, Identifiable {
        public var host: String; public var port: Int; public var url: String?; public var title: String?; public var cwd: String?; public var command: String?
        public var id: String { "\(host)/\(port)" }
        public init(host: String, port: Int, url: String? = nil, title: String? = nil, cwd: String? = nil, command: String? = nil) {
            self.host = host; self.port = port; self.url = url; self.title = title; self.cwd = cwd; self.command = command
        }
    }
    public var simulators: [Simulator]
    public var web: [Web]
    public init(simulators: [Simulator] = [], web: [Web] = []) { self.simulators = simulators; self.web = web }

    public func bestWeb(for session: DevSession?) -> Web? {
        guard !web.isEmpty else { return nil }
        guard let session else { return web.first }
        let slash = CharacterSet(charactersIn: "/")
        let repo = session.repoPath.trimmingCharacters(in: slash)
        let sameHost = web.filter { $0.host == session.host }
        if !repo.isEmpty {
            if let exact = sameHost.first(where: { ($0.cwd ?? "").trimmingCharacters(in: slash) == repo }) { return exact }
            if let rel = sameHost.first(where: { w in
                let c = (w.cwd ?? "").trimmingCharacters(in: slash)
                return !c.isEmpty && (c.hasPrefix(repo + "/") || repo.hasPrefix(c + "/"))
            }) { return rel }
        }
        return sameHost.first ?? web.first
    }
}

public struct DevAttachResult: Decodable, Sendable {
    public var id: String; public var url: String; public var name: String?; public var contentType: String?; public var size: Int?
}

public enum DevStreamParseResult: Sendable {
    case event(DevStreamEvent)
    case malformed(eventName: String)
    case unknown(eventName: String)
}

public enum DevStreamEvent: Sendable {
    case status(sessionId: String, status: String)
    case turn(DevTurn)
    case delta(turnId: String, text: String)
    case tool(turnId: String, tool: DevTool)
    case session(DevSession)
    case collab(sessionId: String, collab: DevCollab)
    case permission(turnId: String, permission: DevPermission)
    case proposal(turnId: String, proposal: DevProposal)
    case ownerAsk(turnId: String, ask: DevOwnerAsk)
    case statusNote(sessionId: String, message: String, phase: String?, progress: Int?)
    case rateLimit(DevLiveRateLimitReading)
    case queue(sessionId: String, queue: [DevQueuedMessage])

    public static func parse(_ m: SSEMessage) -> DevStreamEvent? {
        if case .event(let ev) = parseResult(m) { return ev }
        return nil
    }

    public static func parseResult(_ m: SSEMessage) -> DevStreamParseResult {
        guard let data = m.data.data(using: .utf8) else { return .malformed(eventName: m.event) }
        func dec<T: Decodable>(_ t: T.Type) -> T? { try? AXJSON.decoder.decode(t, from: data) }
        func finish(_ ev: DevStreamEvent?) -> DevStreamParseResult {
            ev.map(DevStreamParseResult.event) ?? .malformed(eventName: m.event)
        }
        struct S: Decodable { var sessionId: String; var status: String }
        struct T: Decodable { var turn: DevTurn }
        struct D: Decodable { var turnId: String; var text: String }
        struct To: Decodable { var turnId: String; var tool: DevTool }
        struct Se: Decodable { var session: DevSession }
        struct C: Decodable { var sessionId: String; var collab: DevCollab }
        struct Pm: Decodable { var turnId: String; var permission: DevPermission }
        struct Pr: Decodable { var turnId: String; var proposal: DevProposal }
        struct OA: Decodable { var turnId: String?; var ask: DevOwnerAsk }
        struct SN: Decodable { var sessionId: String; var message: String; var phase: String?; var progress: Int? }
        struct RL: Decodable { var reading: DevLiveRateLimitReading }
        struct Q: Decodable { var sessionId: String; var queue: [DevQueuedMessage]? }
        return switch m.event {
        case "status": finish(dec(S.self).map { .status(sessionId: $0.sessionId, status: $0.status) })
        case "turn": finish(dec(T.self).map { .turn($0.turn) })
        case "delta": finish(dec(D.self).map { .delta(turnId: $0.turnId, text: $0.text) })
        case "tool": finish(dec(To.self).map { .tool(turnId: $0.turnId, tool: $0.tool) })
        case "session": finish(dec(Se.self).map { .session($0.session) })
        case "collab": finish(dec(C.self).map { .collab(sessionId: $0.sessionId, collab: $0.collab) })
        case "permission": finish(dec(Pm.self).map { .permission(turnId: $0.turnId, permission: $0.permission) })
        case "proposal": finish(dec(Pr.self).map { .proposal(turnId: $0.turnId, proposal: $0.proposal) })
        case "owner_ask": finish(dec(OA.self).map { .ownerAsk(turnId: $0.turnId ?? $0.ask.id, ask: $0.ask) })
        case "status_note": finish(dec(SN.self).map { .statusNote(sessionId: $0.sessionId, message: $0.message, phase: $0.phase, progress: $0.progress) })
        case "rate_limit": finish((dec(RL.self)?.reading ?? dec(DevLiveRateLimitReading.self)).map { .rateLimit($0) })
        case "queue": finish(dec(Q.self).map { .queue(sessionId: $0.sessionId, queue: $0.queue ?? []) })
        default: .unknown(eventName: m.event)
        }
    }
}

public enum Mentions {
    private static func normalizedHost(_ v: Vendor) -> Vendor { v == .gemini ? .agy : v }
    public static func targets(in prompt: String, models: [DevModel], participants: [String]) -> [String] {
        var out: [String] = []
        for w in prompt.split(whereSeparator: \.isWhitespace).filter({ $0.hasPrefix("@") }).map({ $0.dropFirst().lowercased() }) {
            if let exact = models.first(where: { $0.id.lowercased() == w }) { out.append(exact.id); continue }
            let vendor: Vendor? = switch w {
            case "claude", "opus", "sonnet": .claude
            case "codex", "openai", "gpt": .codex
            case "agy", "antigravity", "gemini": .agy
            case "opencode": .opencode
            case "deepseek": .deepseek
            case "kimi", "moonshot": .kimi
            case "grok": .grok
            case "cursor": .cursor
            case "copilot": .copilot
            case "qwen": .qwen
            default: nil
            }
            guard let vendor else { continue }
            if let p = participants.first(where: { normalizedHost(Vendor.of(model: $0)) == vendor }) { out.append(p) }
            else if let m = models.first(where: { normalizedHost($0.vendor) == vendor }) { out.append(m.id) }
        }
        var seen = Set<String>()
        return out.filter { seen.insert($0).inserted }
    }
}

public enum RepoSlashCommands {
    public struct Item: Equatable, Sendable {
        public var name: String; public var detail: String; public var argsHint: String?
        public init(name: String, detail: String, argsHint: String? = nil) { self.name = name; self.detail = detail; self.argsHint = argsHint }
    }
    public enum Resolution: Equatable, Sendable { case prefill(String), send(String) }

    public static func merge(commands: [DevRepoCommandSummary], excluding existingLowercased: Set<String>) -> [Item] {
        var seen = existingLowercased, out: [Item] = []
        for cmd in commands {
            let clean = cmd.name.trimmingCharacters(in: .whitespaces).drop(while: { $0 == "/" }).lowercased()
            guard !clean.isEmpty, seen.insert("/\(clean)").inserted else { continue }
            let hint = cmd.argsHint.map { " \($0)" } ?? ""
            out.append(Item(name: "/\(clean)", detail: "\(cmd.description)\(hint)", argsHint: cmd.argsHint))
        }
        return out
    }

    public static func resolve(name: String, argsHint: String?, explicitSubmit: Bool) -> Resolution {
        (!explicitSubmit && argsHint?.isEmpty == false) ? .prefill("\(name) ") : .send(name)
    }
}
