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
    /// Resolves a provider / vendor identifier or known alias (case-insensitive). Returns `nil` if unknown.
    public static func from(providerId: String) -> Vendor? {
        let key = providerId.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        switch key {
        case "claude", "anthropic": return .claude
        case "codex", "openai": return .codex
        case "agy", "antigravity": return .agy
        case "gemini", "google": return .gemini
        case "opencode", "opencode-go": return .opencode
        case "deepseek": return .deepseek
        case "kimi", "moonshot": return .kimi
        case "grok", "xai": return .grok
        case "cursor": return .cursor
        case "copilot", "github-copilot": return .copilot
        case "qwen", "alibaba": return .qwen
        default: return nil
        }
    }
    /// Resolves a vendor from a model ID (`vendor:model`, `provider/model`, or bare model name).
    /// Explicit `vendor:` and `provider/` prefixes take priority over substring matching so hosted
    /// third-party models (e.g. `agy:kimi-k2`, `cursor:deepseek-r1`, `opencode:opencode-go/deepseek-v4-pro`)
    /// stay under their host CLI vendor. Returns `nil` when unrecognized.
    public static func from(modelName: String) -> Vendor? {
        let m = modelName.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !m.isEmpty else { return nil }
        if let v = from(providerId: m) { return v }
        if let colon = m.firstIndex(of: ":") {
            let head = String(m[..<colon])
            if let v = from(providerId: head) { return v }
        }
        if let slash = m.firstIndex(of: "/") {
            let head = String(m[..<slash])
            if let v = from(providerId: head) { return v }
        }
        if m.hasPrefix("opencode") { return .opencode }
        if m.hasPrefix("agy") || m.hasPrefix("antigravity") { return .agy }
        if m.hasPrefix("codex") || m.hasPrefix("openai") || m.hasPrefix("gpt")
            || (m.hasPrefix("chatgpt-") && m.dropFirst(8).first?.isNumber == true)
            || ["o1", "o3", "o4"].contains(where: { m == $0 || m.hasPrefix("\($0)-") }) { return .codex }
        if m.hasPrefix("claude") || m.hasPrefix("anthropic")
            || ["opus", "sonnet", "haiku"].contains(where: { m == $0 || m.hasPrefix("\($0)-") }) { return .claude }
        if m.hasPrefix("gemini") || m.hasPrefix("google") { return .gemini }
        if m.hasPrefix("deepseek") { return .deepseek }
        if m.hasPrefix("kimi") || m.hasPrefix("moonshot") { return .kimi }
        if m.hasPrefix("grok") || m.hasPrefix("xai") { return .grok }
        if m.hasPrefix("cursor") { return .cursor }
        if m.hasPrefix("copilot") || m.hasPrefix("github-copilot") { return .copilot }
        if m.hasPrefix("qwen") { return .qwen }
        // Token-boundary fallback for unprefixed display names (avoids matching "gpt" inside "chatgpt-style-qwen").
        let tokens = Set(m.components(separatedBy: CharacterSet.alphanumerics.inverted).filter { !$0.isEmpty })
        if tokens.contains("opencode") { return .opencode }
        if tokens.contains("antigravity") || tokens.contains("agy") { return .agy }
        if tokens.contains("claude") || tokens.contains("anthropic")
            || tokens.contains("opus") || tokens.contains("sonnet") || tokens.contains("haiku") { return .claude }
        if tokens.contains("codex") || tokens.contains("gpt") || tokens.contains("openai") { return .codex }
        if tokens.contains("gemini") { return .gemini }
        if tokens.contains("deepseek") { return .deepseek }
        if tokens.contains("kimi") || tokens.contains("moonshot") { return .kimi }
        if tokens.contains("grok") || tokens.contains("xai") { return .grok }
        if tokens.contains("cursor") { return .cursor }
        if tokens.contains("copilot") { return .copilot }
        if tokens.contains("qwen") { return .qwen }
        return nil
    }
    /// Maps a vendor/provider id to its Dev Studio host vendor (unifies `gemini`/`google` under `.agy`).
    public static func devHost(for id: String) -> Vendor? {
        let key = id.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if key == "gemini" || key == "google" { return .agy }
        return from(providerId: key)
    }
    /// Ordered list of active Dev Studio header vendors derived from server-provided models (unifies `.gemini` under `.agy`).
    public static func activeHeaderVendors(from models: [DevModel]) -> [Vendor] {
        let present = Set(models.map { $0.vendor == .gemini ? .agy : $0.vendor })
        guard !present.isEmpty else { return [.claude, .codex, .agy] }
        return Vendor.allCases.filter { $0 != .gemini && present.contains($0) }
    }
    public static func of(model: String) -> Vendor {
        from(modelName: model) ?? .claude
    }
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
    /// Measured round-trip latency in ms (0 for local server).
    public var latencyMs: Int?
    /// Active running/reviewing sessions on this host.
    public var activeAgents: Int?
    /// Host process uptime in seconds.
    public var uptimeSec: Int?
    /// healthy | degraded | offline
    public var health: String?
    /// Short sanitized error code when degraded or offline.
    public var lastError: String?

    public var isDegraded: Bool {
        if !online { return false }
        return health == "degraded" || (latencyMs ?? 0) >= 1500
    }
    public var resolvedHealth: String {
        if !online { return "offline" }
        if let health, !health.isEmpty { return health }
        return isDegraded ? "degraded" : "healthy"
    }
    public var latencyLabel: String {
        if !online { return "오프라인" }
        if id == "server" && (latencyMs ?? 0) == 0 { return "로컬" }
        guard let ms = latencyMs else { return "" }
        if ms >= 1000 { return String(format: "%.1fs", Double(ms) / 1000.0) }
        return "\(ms)ms"
    }
    public var uptimeLabel: String? {
        guard online, let s = uptimeSec, s > 0 else { return nil }
        if s < 3600 { return "\(max(1, s / 60))분 가동" }
        let h = s / 3600
        if h < 48 { return "\(h)시간 가동" }
        return "\(h / 24)일 가동"
    }
}

/// Presentation fallback for known Codex model IDs; server labels and wire IDs stay untouched.
public enum ModelDisplayName {
    public static func codex(_ raw: String) -> String? {
        let model = raw.hasPrefix("codex:") ? String(raw.dropFirst(6)) : raw
        guard let match = model.wholeMatch(of: /^gpt-([0-9]+(?:\.[0-9]+)?)-(astra|sol|terra|luna)$/) else { return nil }
        let name = "GPT-\(match.1)-\(match.2.capitalized)"
        return raw.hasPrefix("codex:") ? "Codex · \(name)" : name
    }

    /// Who serves a model, for badges: OpenCode Go (subscription) and DeepSeek API (pay-per-token) must never
    /// collapse into a bare "OpenCode" / "DeepSeek". `vendor` is a provider id (`opencode-go`, `deepseek`, …) and
    /// `id` an optional `vendor:model` id that may carry the route (`opencode:opencode-go/…`).
    public static func provider(vendor: String, id: String? = nil) -> String {
        let v = vendor.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let i = (id ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if v == "opencode-go" || i.hasPrefix("opencode-go/") || i.hasPrefix("opencode:opencode-go/") { return "OpenCode Go" }
        if v == "opencode" || i.hasPrefix("opencode:") {
            let route = i.hasPrefix("opencode:") ? String(i.dropFirst(9)) : ""
            if route.hasPrefix("deepseek/") { return "OpenCode · DeepSeek API" }
            return "OpenCode"
        }
        if v == "deepseek" || v == "deepseek-api" { return "DeepSeek API" }
        if let known = Vendor.from(providerId: v) { return known.label }
        if !v.isEmpty { return vendor.trimmingCharacters(in: .whitespacesAndNewlines) }
        return Vendor.from(modelName: i).map { provider(vendor: $0.rawValue, id: id) } ?? ""
    }

    /// Readable fallback for a `vendor:model` id the server's model list does not carry
    /// (`opencode:opencode-go/deepseek-v4.1-flash` → `OpenCode Go · deepseek-v4.1-flash`).
    public static func plain(_ id: String) -> String {
        if let name = codex(id) { return name }
        guard let colon = id.firstIndex(of: ":") else { return id }
        let vendor = String(id[..<colon])
        var model = String(id[id.index(after: colon)...])
        if vendor.lowercased() == "opencode", let slash = model.firstIndex(of: "/") {
            model = String(model[model.index(after: slash)...])
        }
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
    /// The effort values the composer offers, in menu order (`nil` = the CLI's own default).
    public static let choices: [String?] = [nil, "auto", "low", "medium", "high", "xhigh", "max"]

    public static func isAuto(_ raw: String?) -> Bool {
        raw?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "auto"
    }

    /// `high` → `깊게`. Unknown values pass through trimmed; nil / blank is the CLI default.
    public static func label(_ raw: String?) -> String {
        let t = (raw ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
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
    /// Short chip name: agy models lead with "agy" so the seat is clear even when truncated ("agy · Gemini 4 Neon High").
    public var chipLabel: String {
        guard vendor == .agy else { return label }
        var bare = label
            .replacingOccurrences(of: " (agy)", with: "")
            .replacingOccurrences(of: "agy · ", with: "")
            .replacingOccurrences(of: "agy ", with: "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        while bare.hasPrefix("·") {
            bare = bare.dropFirst().trimmingCharacters(in: .whitespacesAndNewlines)
        }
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

/// A 개발 탭 project (e.g. frontend · api · mobile): its repos and which AI does which kind of work.
/// A project session is a coordinator that splits the owner's orders into child model sessions.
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
    /// visible | background | off
    public var orchestration: String
    public var worktree: Bool
    public var testCommand: String?
    public var notes: String?
    /// The project's main session: the one the owner talks to; it splits orders into child sessions.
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
    /// Short repo names, e.g. ["ax-devstudio", "web-api"].
    public var repoNames: [String] { repos.map { ($0 as NSString).lastPathComponent } }
}

public struct DevPRBadge: Decodable, Sendable, Hashable {
    public var number: Int
    public var state: String
    public var checks: String?
    public var url: String?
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
    /// What the running agent waits for the owner to answer (the list's 확인 필요).
    public var waiting: DevWaiting?
    /// Number of open `ask_owner` questions attributed to this session (including child asks routed to a coordinator).
    public var openAsks: Int?
    /// Latest open `ask_owner` question for this session (child asks keep their origin in `sessionId`).
    public var latestAsk: DevOwnerAsk?
    /// Persistent registry of owner questions on the session overlay (when included by the server).
    public var ownerAsks: [DevOwnerAsk]?
    public var deletable: Bool?
    /// "ask": every request is a card. nil / "auto": routine work is allowed by the shared policy.
    public var approvalMode: String?
    /// low | medium | high | xhigh | max (nil = the AI's default).
    public var effort: String?
    /// claude-desktop | antigravity: this session goes on in its own copy, which the desktop app does not show.
    public var copyOf: String?
    /// A Claude desktop session with Remote Control on: opens the same conversation in the Claude app (same context, native approvals).
    public var remoteUrl: String?
    /// When the owner last started a new conversation here.
    public var clearedAt: Date?
    /// Owner messages waiting for the running turn to end (kept on the server, run in order).
    public var queue: [DevQueuedMessage]?
    /// How the last turn ended (done | error | stopped …); nil on servers that do not send it.
    public var lastTurnStatus: String?
    /// Background jobs (builds, reviews, CI…) the agent started and still waits on; it goes on by itself when they end.
    public var backgroundTasks: Int?
    /// True when the last turn was cut off by a server restart and can be resumed safely.
    public var resumable: Bool?
    /// Active provider usage/rate-limit hold (and auto-continue schedule), when waiting on a reset.
    public var usageLimit: DevUsageLimitState?
    /// Active/latest orchestration Run owned by this coordinator session.
    public var orchestration: DevOrchestrationSummary?
    /// Bot-started session confined to its own worktree.
    public var confined: Bool?
    /// Linked GitHub/Linear issue that seeded this worktree session.
    public var issueRef: DevIssueRef?
    /// Fan-out group id when part of a multi-agent parallel race.
    public var fanoutId: String?
    /// Compact fan-out badge summary.
    public var fanout: DevFanoutSummary?
    /// Latest live status line reported by the agent (`report_status` / `ax agent report`).
    public var statusNote: String?
    /// The 개발 탭 project this session belongs to (children inherit it).
    public var projectId: String?
    /// A child the project runs in the background (collapsed under its coordinator).
    public var background: Bool?
    /// This session is its project's main session.
    public var projectMain: Bool?
    /// A page this session opened for the owner in the app's browser screen (login, captcha, a result to look at).
    public var live: LiveView?
    /// Whether automatic multi-model orchestration & cross-review is enabled for this root session (defaults to true).
    public var autoOrchestrate: Bool?
    /// Dynamically recommended multi-model team for this session (coordinator / UI / backend / cross-review).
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
    /// Declarative repo slash commands and skills (`.ax/plugin.yaml`, `.ax/commands/*.md`, `.ax/skills/*/SKILL.md`).
    public var plugins: DevRepoPlugins?
    /// Interactive CLI attach metadata for chat ↔ terminal continuity.
    public var attach: DevSessionAttachInfo?

    public var isRunning: Bool { status == "running" || status == "reviewing" }
    /// Running, or between the stages of a collaboration pipeline that is still running (one piece of work).
    public var isBusy: Bool { isRunning || collab?.isRunning == true }
    /// 모든 작업 묻기 (off = 자동 모드, the server default).
    public var asksEverything: Bool { approvalMode == "ask" }
    public var isPlanMode: Bool { approvalMode == "plan" }
    /// True for root sessions when automatic multi-model orchestration & cross-review is enabled (server default: on).
    public var isAutoOrchestrateEnabled: Bool { parentId == nil && (autoOrchestrate ?? true) }
    /// A desktop-app conversation that has not been continued here yet: the next message makes the app's own copy.
    public var willCopyDesktop: Bool { copyOf == nil && clearedAt == nil && (source == "claude-code" || source == "antigravity") }
    /// The Claude app link of this desktop conversation (Remote Control on), when it is a valid claude.ai link.
    public var remoteControlURL: URL? {
        guard let s = remoteUrl, s.hasPrefix("https://claude.ai/code/session_"), let u = URL(string: s) else { return nil }
        return u
    }
    /// How full the conversation is after the last answer that reported it (nothing since a new conversation began).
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
    /// The last line as a person would say it: raw JSON / tool payloads become a short label.
    public var displayLine: String {
        // harness wrappers (`<agent-message from=…>`, `<system-reminder>`…) are not what was said: drop the tags
        let t = lastLine.replacingOccurrences(of: #"</?[A-Za-z][\w-]*(?:\s[^<>]*)?>"#, with: " ", options: .regularExpression)
            .replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        if t.isEmpty { return "대화 \(turnCount)개" }
        // a sub-agent's result handed back to the main agent (English, agent to agent)
        if t.hasPrefix("[Subagent hand-back]") || lastLine.hasPrefix("<agent-message") { return "하위 에이전트 결과를 받았어요" }
        if t.hasPrefix("{") || t.hasPrefix("[") {
            if let d = t.data(using: .utf8), let v = try? JSONDecoder().decode(JSONValue.self, from: d) {
                for k in ["summary", "message", "text", "title", "result"] { if let s = Self.firstString(v, key: k) { return s } }
            }
            return "구조화된 결과를 돌려줬어요"
        }
        // Markdown marks read as noise in a one-line preview.
        return t.replacingOccurrences(of: "**", with: "").replacingOccurrences(of: "`", with: "")
            .replacingOccurrences(of: "^#+\\s*", with: "", options: .regularExpression)
            // [#213](https://…) → #213: the link target is not readable in one line
            .replacingOccurrences(of: #"\[([^\]]+)\]\([^)\s]+\)"#, with: "$1", options: .regularExpression)
    }

    static func firstString(_ v: JSONValue, key: String) -> String? {
        switch v {
        case .object(let o):
            if let s = o[key]?.string, !s.isEmpty { return s }
            for x in o.values { if let s = firstString(x, key: key) { return s } }
        case .array(let a):
            for x in a { if let s = firstString(x, key: key) { return s } }
        default: break
        }
        return nil
    }

    /// Live Activity status: "waiting" (승인 대기중, the timer stops) while a card waits for the owner, else running/done/error.
    public var activityStatus: (status: String, waitingLine: String?) {
        if let w = waiting { return ("waiting", w.shortLine) }
        if isBusy { return ("running", nil) }
        return (status == "error" ? "error" : "done", nil)
    }

    /// Started on a desktop app (Claude Code, Codex, Antigravity) and mirrored here, not started in the AX app.
    public var isMirrored: Bool { source != "studio" }
    /// Only sessions the app runs can be stopped here; a mirrored one runs in its own desktop app.
    public var canStop: Bool { isBusy && !isMirrored }

    /// The phase in words, naming where it happens: "데스크톱에서 작업 중", "백그라운드 작업 2개 진행 중", "한도 대기 중".
    public func phaseLabel(now: Date = .now) -> String {
        let p = phase(now: now)
        if p == .working && isMirrored { return "데스크톱에서 작업 중" }
        if p == .waitingOnWork, let n = backgroundTasks, n > 0 { return "백그라운드 작업 \(n)개 진행 중" }
        if p == .rateLimited, let ul = usageLimit { return ul.compactLabel(now: now) }
        if resumable == true && p != .working && p != .needsYou { return "중단됨 · 재개 가능" }
        return p.label
    }

    /// Heuristic for mirrored desktop sessions whose transcripts have not moved for hours.
    /// This is not proof that the desktop process has stopped.
    /// TODO: Prefer explicit server heartbeat / process-liveness metadata once exposed on mirrored sessions
    /// so genuinely long-running (>6h) silent desktop tools are not demoted to idle.
    /// Audit (2026-12-17): ax-devstudio `src/dev-studio/types.ts` DevSessionSummary has no process
    /// heartbeat/liveness field. `stalledSince` is a child-output watchdog, not desktop process liveness;
    /// host online/latency also cannot establish whether an individual mirrored process is alive.
    public static let staleMirroredRunningAge: TimeInterval = 6 * 3600

    public func isStaleMirroredRunning(now: Date = .now) -> Bool {
        isMirrored && isRunning && collab?.isRunning != true && waiting == nil
            && updatedAt > .distantPast && now.timeIntervalSince(updatedAt) > Self.staleMirroredRunningAge
    }

    /// True when the session is actively running and not a stale mirrored desktop session.
    public func isActivelyBusy(now: Date = .now) -> Bool {
        isBusy && !isStaleMirroredRunning(now: now)
    }

    /// Number of open `ask_owner` questions on this session (compatible with both new `openAsks`/`latestAsk` and old `waiting`).
    public var openAskCount: Int {
        if let n = openAsks, n > 0 { return n }
        if latestAsk?.isPending == true { return 1 }
        if waiting?.isOwnerAsk == true { return max(1, waiting?.count ?? 1) }
        return 0
    }

    /// True when the session is actively working, waiting on background work, or rate-limited (rolled up in "작업 중" trees).
    public func isWorkingLike(now: Date = .now) -> Bool {
        let p = phase(now: now)
        return p == .working || p == .waitingOnWork || p == .rateLimited || isActivelyBusy(now: now)
    }

    /// Convenience property evaluating `isWorkingLike(now: .now)`.
    public var isWorkingLike: Bool { isWorkingLike(now: .now) }

    /// What the session is doing now, in one word for the list and the session screen.
    public func phase(now: Date = .now) -> DevPhase {
        if waiting != nil || openAskCount > 0 || collab?.status == "needs_owner" { return .needsYou }
        if isActivelyBusy(now: now) { return .working }
        if usageLimit != nil { return .rateLimited }
        if let n = backgroundTasks, n > 0 { return .waitingOnWork }
        if status == "error" || lastTurnStatus == "error" { return .failed }
        return .idle
    }

    /// Aggregated token/cost totals across loaded turns (fallback when `views/usage` hasn't returned this session yet).
    public var loadedUsageTotals: (input: Int, output: Int, cacheRead: Int, costUsd: Double, estKrw: Double, turnsWithUsage: Int)? {
        guard let turns else { return nil }
        var inp = 0, out = 0, cr = 0, count = 0
        var usd = 0.0, krw = 0.0
        for t in turns {
            guard let u = t.usage else { continue }
            let ti = u.inputTokens ?? 0
            let to = u.outputTokens ?? 0
            let tc = u.cacheReadTokens ?? 0
            if ti > 0 || to > 0 || (u.costUsd ?? 0) > 0 || (u.estKrw ?? 0) > 0 {
                inp += ti; out += to; cr += tc
                usd += u.costUsd ?? 0
                krw += u.estKrw ?? 0
                count += 1
            }
        }
        guard count > 0 else { return nil }
        return (inp, out, cr, usd, krw, count)
    }

    /// Groups the same repository on both Macs.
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
        func opt<T: Decodable>(_ k: CodingKeys) -> T? { try? c.decodeIfPresent(T.self, forKey: k) }
        id = try c.decode(String.self, forKey: .id)
        host = opt(.host) ?? "server"
        source = opt(.source) ?? "studio"
        title = opt(.title) ?? "개발 세션"
        repoName = opt(.repoName) ?? ""
        repoPath = opt(.repoPath) ?? ""
        repoRemote = opt(.repoRemote)
        branch = opt(.branch)
        model = opt(.model) ?? "claude:opus"
        participants = opt(.participants) ?? [model]
        status = opt(.status) ?? "idle"
        updatedAt = opt(.updatedAt) ?? .distantPast
        createdAt = opt(.createdAt)
        turnCount = opt(.turnCount) ?? 0
        lastLine = opt(.lastLine) ?? ""
        parentId = opt(.parentId)
        worktree = opt(.worktree)
        pr = opt(.pr)
        unreadMessages = opt(.unreadMessages)
        waiting = opt(.waiting)
        openAsks = opt(.openAsks)
        latestAsk = opt(.latestAsk)
        ownerAsks = opt(.ownerAsks)
        deletable = opt(.deletable)
        approvalMode = opt(.approvalMode)
        effort = opt(.effort)
        copyOf = opt(.copyOf)
        remoteUrl = opt(.remoteUrl)
        clearedAt = opt(.clearedAt)
        queue = opt(.queue)
        lastTurnStatus = opt(.lastTurnStatus)
        backgroundTasks = opt(.backgroundTasks)
        resumable = opt(.resumable)
        usageLimit = opt(.usageLimit)
        orchestration = opt(.orchestration)
        confined = opt(.confined)
        issueRef = opt(.issueRef)
        fanoutId = opt(.fanoutId)
        fanout = opt(.fanout)
        statusNote = opt(.statusNote)
        projectId = opt(.projectId)
        background = opt(.background)
        live = opt(.live)
        projectMain = opt(.projectMain)
        autoOrchestrate = opt(.autoOrchestrate)
        recommendedTeam = opt(.recommendedTeam)
        turns = opt(.turns)
        firstIndex = opt(.firstIndex)
        hasMore = opt(.hasMore)
        gitStatus = opt(.gitStatus)
        gitDiffStat = opt(.gitDiffStat)
        streamSeq = opt(.streamSeq)
        subagents = opt(.subagents)
        collab = opt(.collab)
        plugins = opt(.plugins)
        attach = opt(.attach)
    }
}

/// What a session is doing now.
public enum DevPhase: String, Sendable, Hashable, CaseIterable {
    /// A permission or a sub-session proposal waits for the owner.
    case needsYou
    /// An agent runs a turn here (or a pipeline is between stages).
    case working
    /// Background jobs it started still run; no turn runs now, it goes on by itself when they end.
    case waitingOnWork
    /// Held by a provider usage/rate limit; waiting for reset or manual fallback.
    case rateLimited
    /// The last turn ended with an error.
    case failed
    /// Nothing runs (the last turn ended; the agent may still be asked to go on).
    case idle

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
    /// Shown now in the list's top sections (needs the owner, or something moves).
    public var isLive: Bool { self == .needsYou || self == .working || self == .waitingOnWork || self == .rateLimited }
}

/// Persisted provider usage/rate-limit hold for a session, with bounded auto-continue (Phase 1–2).
public struct DevUsageLimitState: Codable, Sendable, Hashable {
    public var vendor: Vendor
    public var model: String
    /// quota | rate_limit
    public var kind: String
    public var reason: String
    public var hitAt: Date?
    public var resetsAt: Date?
    public var autoContinue: Bool
    public var attempts: Int
    public var maxAttempts: Int
    /// Suggested alternative model/provider when the current one is exhausted.
    public var fallbackModel: String?
    public var fallbackReason: String?

    public init(vendor: Vendor, model: String, kind: String = "quota", reason: String = "", hitAt: Date? = nil, resetsAt: Date? = nil,
                autoContinue: Bool = true, attempts: Int = 0, maxAttempts: Int = 3, fallbackModel: String? = nil, fallbackReason: String? = nil) {
        self.vendor = vendor; self.model = model; self.kind = kind; self.reason = reason; self.hitAt = hitAt; self.resetsAt = resetsAt
        self.autoContinue = autoContinue; self.attempts = attempts; self.maxAttempts = maxAttempts; self.fallbackModel = fallbackModel; self.fallbackReason = fallbackReason
    }

    enum CodingKeys: String, CodingKey {
        case vendor, model, kind, reason, hitAt, resetsAt, autoContinue, attempts, maxAttempts, fallbackModel, fallbackReason
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        func opt<T: Decodable>(_ k: CodingKeys) -> T? { try? c.decodeIfPresent(T.self, forKey: k) }
        vendor = opt(.vendor) ?? .claude
        model = opt(.model) ?? ""
        kind = opt(.kind) ?? "quota"
        reason = opt(.reason) ?? ""
        hitAt = opt(.hitAt)
        resetsAt = opt(.resetsAt)
        autoContinue = opt(.autoContinue) ?? false
        attempts = opt(.attempts) ?? 0
        maxAttempts = opt(.maxAttempts) ?? 3
        fallbackModel = opt(.fallbackModel)
        fallbackReason = opt(.fallbackReason)
    }

    public var isQuota: Bool { kind == "quota" }

    /// Seconds remaining until reset (0 when already past, nil when unknown).
    public func remainingSeconds(now: Date = .now) -> TimeInterval? {
        guard let resetsAt else { return nil }
        return max(0, resetsAt.timeIntervalSince(now))
    }

    /// Short Korean countdown for list rows and banners.
    public func compactLabel(now: Date = .now) -> String {
        guard let sec = remainingSeconds(now: now) else { return "한도 대기 중" }
        if sec < 60 { return autoContinue ? "곧 자동 재개" : "한도 해제됨" }
        let mins = Int((sec / 60).rounded(.up))
        if mins < 60 { return "한도 대기 · \(mins)분 후" }
        let h = mins / 60, m = mins % 60
        return m > 0 ? "한도 대기 · \(h)시간 \(m)분 후" : "한도 대기 · \(h)시간 후"
    }
}

/// Per-task DAG state inside `DevOrchestrationSummary.tasks` (Phase 5, backward-compatible).
public struct DevOrchestrationTask: Codable, Sendable, Hashable, Identifiable {
    public var id: String
    public var title: String
    /// pending | ready | dispatched | completed | failed | blocked
    public var status: String
    /// Server failure/retry counter: 0 on initial dispatch, increments on each failed attempt up to `maxAttempts`.
    public var attempts: Int
    public var maxAttempts: Int
    public var deps: [String]
    public var workerSessionId: String?
    public var branch: String?
    public var model: String?
    public var error: String?

    public init(
        id: String,
        title: String,
        status: String,
        attempts: Int = 0,
        maxAttempts: Int = 3,
        deps: [String] = [],
        workerSessionId: String? = nil,
        branch: String? = nil,
        model: String? = nil,
        error: String? = nil
    ) {
        self.id = id
        self.title = title
        self.status = status
        self.attempts = attempts
        self.maxAttempts = maxAttempts
        self.deps = deps
        self.workerSessionId = workerSessionId
        self.branch = branch
        self.model = model
        self.error = error
    }

    enum CodingKeys: String, CodingKey {
        case id, title, status, attempts, maxAttempts, deps, workerSessionId, branch, model, error
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        func opt<T: Decodable>(_ k: CodingKeys) -> T? { try? c.decodeIfPresent(T.self, forKey: k) }
        id = opt(.id) ?? ""
        title = opt(.title) ?? ""
        let rawStatus: String? = opt(.status)
        let trimmedStatus = rawStatus?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        status = trimmedStatus.isEmpty ? "pending" : trimmedStatus
        attempts = opt(.attempts) ?? 0
        maxAttempts = opt(.maxAttempts) ?? 3
        deps = opt(.deps) ?? []
        workerSessionId = opt(.workerSessionId)
        branch = opt(.branch)
        model = opt(.model)
        error = opt(.error)
    }

    public var isCompleted: Bool { status == "completed" }
    public var isActive: Bool { status == "dispatched" || status == "ready" }
    public var isFailed: Bool { status == "failed" }
    public var isBlocked: Bool { status == "blocked" }
    public var hasRetries: Bool { attempts > 0 }
    /// Non-empty trimmed worker session id when a child session is linked to this task (global `<host>/<id>` format).
    public var normalizedWorkerSessionId: String? {
        guard let raw = workerSessionId?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else { return nil }
        return raw
    }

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

    /// Short Korean retry/failure count pill text when `attempts > 0` (server `attempts` counts failures/retries).
    public var retryLabel: String? {
        guard attempts > 0 else { return nil }
        let count = maxAttempts > 0 ? "\(attempts)/\(maxAttempts)" : "\(attempts)"
        return status == "failed" ? "실패 \(count)" : "재시도 \(count)"
    }

    /// Compact dependency summary when `deps` contains at least one non-blank id.
    public var depsLabel: String? {
        let cleaned = deps.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
        guard !cleaned.isEmpty else { return nil }
        return "의존: \(cleaned.joined(separator: ", "))"
    }
}

/// Compact orchestration Run summary attached to a coordinator session summary (Phase 1 + Phase 5 tasks).
public struct DevOrchestrationSummary: Codable, Sendable, Hashable {
    public var runId: String
    public var objective: String
    /// running | completed | failed | stopped
    public var status: String
    public var total: Int
    public var done: Int
    public var active: Int
    public var failed: Int
    public var blocked: Int
    public var tasks: [DevOrchestrationTask]

    public init(
        runId: String,
        objective: String,
        status: String,
        total: Int,
        done: Int,
        active: Int,
        failed: Int,
        blocked: Int,
        tasks: [DevOrchestrationTask] = []
    ) {
        self.runId = runId; self.objective = objective; self.status = status
        self.total = total; self.done = done; self.active = active; self.failed = failed; self.blocked = blocked
        self.tasks = tasks
    }

    enum CodingKeys: String, CodingKey { case runId, objective, status, total, done, active, failed, blocked, tasks }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        func opt<T: Decodable>(_ k: CodingKeys) -> T? { try? c.decodeIfPresent(T.self, forKey: k) }
        runId = opt(.runId) ?? ""
        objective = opt(.objective) ?? ""
        status = opt(.status) ?? "running"
        total = opt(.total) ?? 0
        done = opt(.done) ?? 0
        active = opt(.active) ?? 0
        failed = opt(.failed) ?? 0
        blocked = opt(.blocked) ?? 0
        tasks = opt(.tasks) ?? []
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

/// The latest open card on a session's running turn, and how many are open.
public struct DevWaiting: Codable, Sendable, Hashable {
    /// permission | proposal | owner_ask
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
        kind = (try? c.decodeIfPresent(String.self, forKey: .kind)) ?? "permission"
        id = (try? c.decodeIfPresent(String.self, forKey: .id)) ?? ""
        title = (try? c.decodeIfPresent(String.self, forKey: .title)) ?? ""
        count = (try? c.decodeIfPresent(Int.self, forKey: .count)) ?? 1
        since = try? c.decodeIfPresent(Date.self, forKey: .since)
    }
    /// One short line for the Dynamic Island: what the agent waits for.
    public var shortLine: String {
        let t = title.replacingOccurrences(of: "\\s+", with: " ", options: .regularExpression).trimmingCharacters(in: .whitespaces)
        let cut = t.count > 60 ? String(t.prefix(59)) + "…" : t
        let line = isProposal ? "하위 세션 제안: " + cut : isOwnerAsk ? "질문: " + cut : cut
        return count > 1 ? line + " 외 \(count - 1)건" : line
    }
}

/// Interactive question from an agent (`ask_owner` MCP / `ax agent ask`, also used for `GET views/devstudio?asks=1`).
/// Leniently decodes all optional contract fields so older servers continue working seamlessly.
public struct DevOwnerAsk: Codable, Sendable, Hashable, Identifiable {
    public var id: String
    public var question: String
    public var options: [String]?
    /// Free-text answer is always available on new servers (defaults to true when omitted).
    public var allowText: Bool?
    public var urgent: Bool?
    /// pending | answered | expired
    public var state: String
    /// The owner's answer text (same as `choice` when an option was tapped).
    public var answer: String?
    /// The option label tapped by the owner, when answered via `options`.
    public var choice: String?
    /// Session that asked (global `<host>/<id>` through hub, or local id).
    public var sessionId: String?
    /// Title of the session that asked (shown when routed from a child session).
    public var askerTitle: String?
    /// Coordinator/main session a child's card is also routed under.
    public var parentSessionId: String?
    /// Title of the coordinator/main session.
    public var parentTitle: String?
    /// Host id (populated on `GET views/devstudio?asks=1`).
    public var host: String?
    /// Model that asked.
    public var model: String?
    public var at: Date?
    public var answeredAt: Date?
    public var expiresAt: Date?

    public var isPending: Bool { state == "pending" }
    public var isAnswered: Bool { state == "answered" }
    public var isExpired: Bool { state == "expired" }
    public var allowsFreeText: Bool { allowText ?? true }
    /// Non-empty answer text (`answer` preferred, falling back to `choice`).
    public var resolvedAnswer: String? {
        if let a = answer?.trimmingCharacters(in: .whitespacesAndNewlines), !a.isEmpty { return a }
        if let c = choice?.trimmingCharacters(in: .whitespacesAndNewlines), !c.isEmpty { return c }
        return nil
    }
    /// True when this question originated from a child session routed under a coordinator.
    public var isFromChild: Bool {
        guard let parent = parentSessionId, !parent.isEmpty else { return false }
        return sessionId != parent
    }

    public init(
        id: String,
        question: String,
        options: [String]? = nil,
        allowText: Bool? = true,
        urgent: Bool? = false,
        state: String = "pending",
        answer: String? = nil,
        choice: String? = nil,
        sessionId: String? = nil,
        askerTitle: String? = nil,
        parentSessionId: String? = nil,
        parentTitle: String? = nil,
        host: String? = nil,
        model: String? = nil,
        at: Date? = .now,
        answeredAt: Date? = nil,
        expiresAt: Date? = nil
    ) {
        self.id = id; self.question = question; self.options = options; self.allowText = allowText
        self.urgent = urgent; self.state = state; self.answer = answer; self.choice = choice
        self.sessionId = sessionId; self.askerTitle = askerTitle
        self.parentSessionId = parentSessionId; self.parentTitle = parentTitle
        self.host = host; self.model = model
        self.at = at; self.answeredAt = answeredAt; self.expiresAt = expiresAt
    }

    enum CodingKeys: String, CodingKey {
        case id, question, options, allowText, urgent, state, answer, choice
        case sessionId, askerTitle, parentSessionId, parentTitle, host, model
        case at, answeredAt, expiresAt
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        func opt<T: Decodable>(_ k: CodingKeys) -> T? { try? c.decodeIfPresent(T.self, forKey: k) }
        func optDate(_ k: CodingKeys) -> Date? {
            if let d: Date = opt(k) { return d }
            if let s: String = opt(k) { return AXJSON.parseDate(s) }
            return nil
        }
        id = try c.decode(String.self, forKey: .id)
        question = opt(.question) ?? ""
        let rawOptions: [String]? = opt(.options)
        options = rawOptions?.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
        allowText = opt(.allowText)
        urgent = opt(.urgent)
        state = opt(.state) ?? "pending"
        answer = opt(.answer)
        choice = opt(.choice)
        sessionId = opt(.sessionId)
        askerTitle = opt(.askerTitle)
        parentSessionId = opt(.parentSessionId)
        parentTitle = opt(.parentTitle)
        host = opt(.host)
        model = opt(.model)
        at = optDate(.at)
        answeredAt = optDate(.answeredAt)
        expiresAt = optDate(.expiresAt)
    }
}

/// Response of `GET views/devstudio?asks=1`. `asks` is nil on older servers that ignore the query parameter.
public struct DevOpenAsksResponse: Decodable, Sendable {
    public var asks: [DevOwnerAsk]?
    public var models: [DevModel]?
    enum CodingKeys: String, CodingKey { case asks, models }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        asks = try? c.decodeIfPresent([DevOwnerAsk].self, forKey: .asks)
        models = try? c.decodeIfPresent([DevModel].self, forKey: .models)
    }
}

/// Declarative per-repo slash command summary from `.ax/plugin.yaml` or `.ax/commands/*.md`.
public struct DevRepoCommandSummary: Codable, Sendable, Hashable, Identifiable {
    public var name: String
    public var description: String
    public var argsHint: String?
    public var model: String?
    public var readOnly: Bool?
    public var id: String { name }
}

/// Declarative per-repo skill summary from `.ax/plugin.yaml` or `.ax/skills/<name>/SKILL.md`.
public struct DevRepoSkillSummary: Codable, Sendable, Hashable, Identifiable {
    public var name: String
    public var description: String
    public var file: String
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
        name = try? c.decodeIfPresent(String.self, forKey: .name)
        description = try? c.decodeIfPresent(String.self, forKey: .description)
        commands = (try? c.decodeIfPresent([DevRepoCommandSummary].self, forKey: .commands)) ?? []
        skills = (try? c.decodeIfPresent([DevRepoSkillSummary].self, forKey: .skills)) ?? []
    }
}

/// Live rate-limit window reading pushed over `GET dev/stream` (`event: rate_limit`).
/// Accepts `utilization` (0…1) or `usedPercent` (0…100) and Unix seconds, Unix ms (>1e12), or ISO-8601 `resetsAt`.
public struct DevRateLimitWindowReading: Codable, Sendable, Hashable {
    public var utilization: Double
    public var resetsAt: Date?
    public var estimated: Bool?
    public var resetsAtDate: Date? { resetsAt }
    public var usedPercent: Double { (min(1, max(0, utilization)) * 100).rounded() }

    public init(utilization: Double, resetsAt: Date? = nil, estimated: Bool? = nil) {
        self.utilization = utilization
        self.resetsAt = resetsAt
        self.estimated = estimated
    }

    public init(utilization: Double, resetsAt epochSeconds: Double, estimated: Bool? = nil) {
        self.utilization = utilization
        self.resetsAt = Date(timeIntervalSince1970: epochSeconds > 1e12 ? epochSeconds / 1000.0 : epochSeconds)
        self.estimated = estimated
    }

    enum CodingKeys: String, CodingKey { case utilization, usedPercent, resetsAt, estimated }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        if let u = try? c.decodeIfPresent(Double.self, forKey: .utilization), u.isFinite {
            utilization = u
        } else if let p = try? c.decodeIfPresent(Double.self, forKey: .usedPercent), p.isFinite {
            utilization = p / 100.0
        } else {
            throw DecodingError.dataCorrupted(
                DecodingError.Context(codingPath: c.codingPath, debugDescription: "Missing finite utilization or usedPercent in rate_limit window")
            )
        }
        if let epoch = try? c.decodeIfPresent(Double.self, forKey: .resetsAt) {
            resetsAt = (epoch.isFinite && epoch > 0)
                ? Date(timeIntervalSince1970: epoch > 1e12 ? epoch / 1000.0 : epoch)
                : nil
        } else if let iso = try? c.decodeIfPresent(String.self, forKey: .resetsAt), let d = AXJSON.parseDate(iso) {
            resetsAt = d
        } else {
            resetsAt = nil
        }
        estimated = try? c.decodeIfPresent(Bool.self, forKey: .estimated)
    }
    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(utilization, forKey: .utilization)
        try c.encodeIfPresent(resetsAt?.timeIntervalSince1970, forKey: .resetsAt)
        try c.encodeIfPresent(estimated, forKey: .estimated)
    }
}

/// Live rate-limit snapshot emitted on `GET /m/v1/app/dev/stream` (`event: rate_limit`,
/// matching ax-devstudio / TOP-C stream contract: either `{ "reading": { ... } }` or flat reading fields).
public struct DevLiveRateLimitReading: Codable, Sendable, Hashable {
    public var vendor: Vendor
    /// Preserves the original wire vendor string (e.g. "anthropic", "google", "deepseek") for family/display resolution.
    public var rawVendor: String?
    public var account: String?
    public var status: String?
    public var fiveHour: DevRateLimitWindowReading?
    public var sevenDay: DevRateLimitWindowReading?
    public var at: Date?
    /// Local receipt timestamp stamped on SSE ingest so undated (`at == nil`) events still expire after max age
    /// without masquerading as an explicit server timestamp that could beat newer server snapshots.
    public var receivedAt: Date?

    public var key: String {
        let acctKey = (account ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return "\(vendor.rawValue):\(acctKey)"
    }

    public init(
        vendor: Vendor,
        account: String? = nil,
        status: String? = nil,
        fiveHour: DevRateLimitWindowReading? = nil,
        sevenDay: DevRateLimitWindowReading? = nil,
        at: Date? = .now,
        rawVendor: String? = nil,
        receivedAt: Date? = nil
    ) {
        self.vendor = vendor
        self.rawVendor = rawVendor
        self.account = account
        self.status = status
        self.fiveHour = fiveHour
        self.sevenDay = sevenDay
        self.at = at
        self.receivedAt = receivedAt
    }

    enum CodingKeys: String, CodingKey { case vendor, account, status, fiveHour, sevenDay, at }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        guard let raw = (try? c.decodeIfPresent(String.self, forKey: .vendor))?
            .trimmingCharacters(in: .whitespacesAndNewlines),
              !raw.isEmpty else {
            throw DecodingError.dataCorruptedError(forKey: .vendor, in: c, debugDescription: "Missing non-empty vendor in rate_limit reading")
        }
        rawVendor = raw
        guard let resolved = Vendor(rawValue: raw.lowercased())
            ?? Vendor.from(providerId: raw)
            ?? Vendor.from(modelName: raw) else {
            throw DecodingError.dataCorruptedError(forKey: .vendor, in: c, debugDescription: "Unsupported vendor '\(raw)' in rate_limit reading")
        }
        vendor = resolved
        account = (try? c.decodeIfPresent(String.self, forKey: .account))?.trimmingCharacters(in: .whitespacesAndNewlines)
        status = (try? c.decodeIfPresent(String.self, forKey: .status))?.trimmingCharacters(in: .whitespacesAndNewlines)
        fiveHour = try? c.decodeIfPresent(DevRateLimitWindowReading.self, forKey: .fiveHour)
        sevenDay = try? c.decodeIfPresent(DevRateLimitWindowReading.self, forKey: .sevenDay)
        if let rawAt = try? c.decodeIfPresent(Double.self, forKey: .at) {
            at = (rawAt.isFinite && rawAt > 0)
                ? Date(timeIntervalSince1970: rawAt > 1_000_000_000_000 ? rawAt / 1000.0 : rawAt)
                : nil
        } else if let iso = try? c.decodeIfPresent(String.self, forKey: .at), let d = AXJSON.parseDate(iso) {
            at = d
        } else {
            at = nil
        }
        let hasSignal = fiveHour != nil || sevenDay != nil || (status?.isEmpty == false)
        guard hasSignal else {
            throw DecodingError.dataCorrupted(DecodingError.Context(codingPath: c.codingPath, debugDescription: "rate_limit reading has neither window nor status"))
        }
    }
    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(rawVendor ?? vendor.rawValue, forKey: .vendor)
        try c.encodeIfPresent(account, forKey: .account)
        try c.encodeIfPresent(status, forKey: .status)
        try c.encodeIfPresent(fiveHour, forKey: .fiveHour)
        try c.encodeIfPresent(sevenDay, forKey: .sevenDay)
        try c.encodeIfPresent(at?.timeIntervalSince1970, forKey: .at)
    }
}

/// An owner message sent while the agent was busy: waits on the server and runs after the current turn.
public struct DevQueuedMessage: Codable, Sendable, Hashable, Identifiable {
    public var id: String
    public var text: String
    public var images: [String]?
    public var targets: [String]?
    public var mode: String?
    public var model: String?
    public var at: Date?
    /// Shown at once while the server has not answered yet (no actions on it).
    public var isLocal: Bool { id.hasPrefix("local-") }
    public init(id: String, text: String, images: [String]? = nil, targets: [String]? = nil, mode: String? = nil, model: String? = nil, at: Date? = .now) {
        self.id = id; self.text = text; self.images = images; self.targets = targets; self.mode = mode; self.model = model; self.at = at
    }
    enum CodingKeys: String, CodingKey { case id, text, images, targets, mode, model, at }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        func opt<T: Decodable>(_ k: CodingKeys) -> T? { try? c.decodeIfPresent(T.self, forKey: k) }
        id = try c.decode(String.self, forKey: .id)
        text = opt(.text) ?? ""
        images = opt(.images); targets = opt(.targets); mode = opt(.mode); model = opt(.model); at = opt(.at)
    }
}

/// What a session's agents load: instruction files, memory, config and our harness brief (read-only, secrets masked).
public struct DevInstructions: Decodable, Sendable, Hashable {
    public struct File: Decodable, Sendable, Hashable, Identifiable {
        /// claude | codex | agy | all (our harness)
        public var vendor: String
        /// user | project | ancestor | memory | config | harness | brief
        public var scope: String
        public var label: String
        public var path: String
        public var content: String
        public var truncated: Bool?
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
            func opt<T: Decodable>(_ k: CodingKeys) -> T? { try? c.decodeIfPresent(T.self, forKey: k) }
            vendor = opt(.vendor) ?? "all"
            scope = opt(.scope) ?? "project"
            label = opt(.label) ?? "지침"
            path = opt(.path) ?? ""
            content = opt(.content) ?? ""
            truncated = opt(.truncated)
        }
    }
    public var cwd: String
    public var files: [File]
    public var notes: [String]
    /// Vendor groups in a fixed order, empty ones left out. Unifies aliases via `Vendor.devHost(for:)` so headers never duplicate.
    public var groups: [(vendor: String, title: String, files: [File])] {
        let normalize: (String) -> String = { v in
            let k = v.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            return Vendor.devHost(for: k)?.rawValue ?? k
        }
        let order = Vendor.allCases.filter { $0 != .gemini }.map(\.rawValue) + ["all"]
        let known = Set(order)
        let normalizedFiles = files.map { (key: normalize($0.vendor), file: $0) }
        let others = Array(Set(normalizedFiles.map(\.key)).subtracting(known)).sorted()
        return (order + others).compactMap { v in
            let f = normalizedFiles.filter { $0.key == v }.map(\.file)
            guard let first = f.first else { return nil }
            let title = known.contains(v) ? Self.title(v) : first.vendor.trimmingCharacters(in: .whitespacesAndNewlines)
            return (v, title, f)
        }
    }
    public static func title(_ vendor: String) -> String {
        let key = vendor.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if key == "all" { return "AX 하네스" }
        return Vendor.devHost(for: key)?.label ?? vendor
    }
    enum CodingKeys: String, CodingKey { case cwd, files, notes }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        cwd = (try? c.decodeIfPresent(String.self, forKey: .cwd)) ?? ""
        files = (try? c.decodeIfPresent([File].self, forKey: .files)) ?? []
        notes = (try? c.decodeIfPresent([String].self, forKey: .notes)) ?? []
    }
}

/// A multi-AI pipeline running in a session: discussion, or implement → cross-vendor review → fix → test → PR → owner merge.
public struct DevCollab: Codable, Sendable, Hashable {
    public struct Step: Codable, Sendable, Hashable, Identifiable {
        public var stage: String
        public var status: String
        public var detail: String?
        public var at: Date?
        public var id: String { stage }
    }
    public var kind: String
    public var members: [String]
    public var status: String
    public var round: Int?
    public var stage: String?
    public var steps: [Step]?
    public var prUrl: String?
    public var cardId: String?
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

/// A subagent a main session started (Claude Code Task, Codex sub-session). Shown apart from the main transcript.
public struct DevSubagent: Codable, Sendable, Hashable, Identifiable {
    public var id: String
    public var title: String
    public var model: String?
    public var status: String?
    public var turnCount: Int?
    public var lastLine: String?
    public var isRunning: Bool { status == "running" }
}

public struct DevTool: Codable, Sendable, Hashable, Identifiable {
    public var id: String
    public var name: String
    public var summary: String
    public var input: String?
    public var output: String?
    public var status: String
    /// The page carries a shortened input/output; the full one comes from `?session=&tool=`.
    public var truncated: Bool?
    /// Length (UTF-16) of the turn's text when this call started: text and calls are shown in that order.
    public var textAt: Int?
    /// File edits: `@@ path` starts a file, then lines prefixed `-` / `+` / ` `.
    public var diff: String?
    public var isEdit: Bool { symbol == "pencil.line" || (diff?.isEmpty == false) }

    public var symbol: String {
        let n = name.lowercased()
        if n.contains("read") || n.contains("view") || n.contains("cat") { return "doc.text.magnifyingglass" }
        if n.contains("edit") || n.contains("write") || n.contains("patch") || n.contains("apply") { return "pencil.line" }
        if n.contains("bash") || n.contains("shell") || n.contains("exec") || n.contains("command") { return "terminal" }
        if n.contains("grep") || n.contains("glob") || n.contains("search") || n.contains("find") { return "magnifyingglass" }
        if n.contains("web") || n.contains("fetch") || n.contains("browser") { return "globe" }
        if n.contains("todo") || n.contains("plan") { return "checklist" }
        if n.contains("agent") || n.contains("task") { return "person.2" }
        return "wrench.and.screwdriver"
    }
}

public struct DevImageRef: Codable, Sendable, Hashable, Identifiable {
    public var id: String
    public var url: String
    public var name: String?
    public var contentType: String?
    public var size: Int?
    public var kind: String?
    /// Optional local bytes for instant optimistic rendering before server echo (never serialized).
    public var localData: Data?

    public init(
        id: String,
        url: String,
        name: String? = nil,
        contentType: String? = nil,
        size: Int? = nil,
        kind: String? = nil,
        localData: Data? = nil
    ) {
        self.id = id
        self.url = url
        self.name = name
        self.contentType = contentType
        self.size = size
        self.kind = kind
        self.localData = localData
    }

    enum CodingKeys: String, CodingKey { case id, url, name, contentType, size, kind }

    public init(from decoder: Decoder) throws {
        // Backwards compatibility with older turns storing plain string paths/URLs (`images: string[]`).
        if let single = try? decoder.singleValueContainer(), let raw = try? single.decode(String.self) {
            let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            self.id = trimmed
            self.url = trimmed
            let last = (trimmed as NSString).lastPathComponent
            self.name = last.isEmpty ? nil : last
            self.contentType = nil
            self.size = nil
            self.kind = nil
            self.localData = nil
            return
        }
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = (try? c.decode(String.self, forKey: .id)) ?? UUID().uuidString
        url = (try? c.decode(String.self, forKey: .url)) ?? ""
        name = try? c.decodeIfPresent(String.self, forKey: .name)
        contentType = try? c.decodeIfPresent(String.self, forKey: .contentType)
        size = try? c.decodeIfPresent(Int.self, forKey: .size)
        kind = try? c.decodeIfPresent(String.self, forKey: .kind)
        localData = nil
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(id, forKey: .id)
        try c.encode(url, forKey: .url)
        try c.encodeIfPresent(name, forKey: .name)
        try c.encodeIfPresent(contentType, forKey: .contentType)
        try c.encodeIfPresent(size, forKey: .size)
        try c.encodeIfPresent(kind, forKey: .kind)
    }
}
public struct DevFrom: Codable, Sendable, Hashable { public var sessionId: String; public var title: String; public var host: String? }
public struct DevReview: Codable, Sendable, Hashable {
    public struct Issue: Codable, Sendable, Hashable { public var severity: String; public var file: String?; public var detail: String }
    public var verdict: String
    public var summary: String
    public var issues: [Issue]?
}
public struct DevUsage: Codable, Sendable, Hashable {
    public var inputTokens: Int?; public var outputTokens: Int?
    public var cacheReadTokens: Int?; public var cacheWriteTokens: Int?; public var reasoningTokens: Int?
    public var costUsd: Double?; public var estKrw: Double?; public var durationMs: Int?
    public var contextTokens: Int?; public var contextWindow: Int?
    public var account: String?

    public var totalTokens: Int { (inputTokens ?? 0) + (outputTokens ?? 0) }
    public var cacheHitRate: Double? {
        guard let cr = cacheReadTokens, cr > 0 else { return nil }
        let denom = (inputTokens ?? 0) + cr
        return denom > 0 ? Double(cr) / Double(denom) : nil
    }
}

/// One piece of an answer in the order it happened: text, or the tool calls made at that point.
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

/// An approval a live agent waits for (or got): a card on the running turn, answered with `DevStore.answer`.
public struct DevPermission: Codable, Sendable, Hashable, Identifiable {
    public var id: String
    public var tool: String
    public var title: String
    public var detail: String?
    /// edit | execute | read | fetch | other
    public var kind: String
    /// pending | allowed | denied | expired
    public var state: String
    public var forSession: Bool?
    /// Allowed by auto mode without asking: a small line, not a card.
    public var auto: Bool?
    /// Why auto mode still asks the owner (one Korean line).
    public var reason: String?
    public var isPending: Bool { state == "pending" }
    public var isAuto: Bool { auto == true && !isPending }
    public init(id: String, tool: String, title: String, detail: String? = nil, kind: String = "other", state: String = "pending", forSession: Bool? = nil,
                auto: Bool? = nil, reason: String? = nil) {
        self.id = id; self.tool = tool; self.title = title; self.detail = detail; self.kind = kind; self.state = state; self.forSession = forSession
        self.auto = auto; self.reason = reason
    }
    enum CodingKeys: String, CodingKey { case id, tool, title, detail, kind, state, forSession, auto, reason }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        tool = (try? c.decodeIfPresent(String.self, forKey: .tool)) ?? "tool"
        title = (try? c.decodeIfPresent(String.self, forKey: .title)) ?? ""
        detail = try? c.decodeIfPresent(String.self, forKey: .detail)
        kind = (try? c.decodeIfPresent(String.self, forKey: .kind)) ?? "other"
        state = (try? c.decodeIfPresent(String.self, forKey: .state)) ?? "pending"
        forSession = try? c.decodeIfPresent(Bool.self, forKey: .forSession)
        auto = try? c.decodeIfPresent(Bool.self, forKey: .auto)
        reason = try? c.decodeIfPresent(String.self, forKey: .reason)
    }
}

/// An agent's proposal to hand a piece of work to a new sub-session (`propose_subsession`, any AI). Nothing starts
/// until the owner answers with `DevStore.answer(_:proposal:…)`.
public struct DevProposal: Codable, Sendable, Hashable, Identifiable {
    public var id: String
    public var title: String
    public var brief: String
    /// Model id the agent picked (the owner may change it).
    public var model: String
    public var worktree: Bool
    /// pending | created | declined | expired
    public var state: String
    public var childId: String?
    public var at: Date?
    public var isPending: Bool { state == "pending" }
    public init(id: String, title: String, brief: String, model: String, worktree: Bool = true, state: String = "pending", childId: String? = nil) {
        self.id = id; self.title = title; self.brief = brief; self.model = model; self.worktree = worktree; self.state = state; self.childId = childId
    }
    enum CodingKeys: String, CodingKey { case id, title, brief, model, worktree, state, childId, at }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        func opt<T: Decodable>(_ k: CodingKeys) -> T? { try? c.decodeIfPresent(T.self, forKey: k) }
        id = try c.decode(String.self, forKey: .id)
        title = opt(.title) ?? "하위 세션"
        brief = opt(.brief) ?? ""
        model = opt(.model) ?? "claude:sonnet"
        worktree = opt(.worktree) ?? true
        state = opt(.state) ?? "pending"
        childId = opt(.childId)
        at = opt(.at)
    }
}

public struct DevTurn: Codable, Sendable, Hashable, Identifiable {
    public var id: String
    public var role: String
    public var model: String?
    public var vendor: Vendor?
    public var text: String
    public var at: Date
    public var status: String?
    public var diffStat: String?
    public var tools: [DevTool]?
    public var images: [DevImageRef]?
    /// File attachments / deliverables produced or attached on a turn (leniently decodes `attachments`, `files`, or `artifacts`).
    public var attachments: [Attachment]?
    public var from: DevFrom?
    public var review: DevReview?
    public var usage: DevUsage?
    /// Role in a collaboration: implement, review, fix, discuss, summary, test, ship.
    public var collabRole: String?
    /// Model ids this turn speaks to (AI-to-AI).
    public var to: [String]?
    /// What the agent asked the owner to allow during this turn (latest last).
    public var permissions: [DevPermission]?
    public var pendingPermission: DevPermission? { permissions?.last(where: \.isPending) }
    /// Sub-sessions the agent proposed during this turn.
    public var proposals: [DevProposal]?
    /// A user turn the owner did not write: sub-session reports handed to the AI (shown as a note, not the owner's bubble).
    public var fromReport: Bool?
    /// The agent went on by itself (background work finished), not because the owner wrote.
    public var selfStarted: Bool?
    /// Interrupted mid-turn by a daemon restart/crash (recoverable via `resume`).
    public var interrupted: Bool?
    /// The owner (or a stop) ended this turn.
    public var aborted: Bool?
    /// Owner questions asked during this turn (`ask_owner` MCP / `ax agent ask`).
    public var ownerAsks: [DevOwnerAsk]?

    public var isRunning: Bool { status == "running" }
    public var resolvedVendor: Vendor { vendor ?? Vendor.of(model: model ?? "") }

    /// Text and tool calls interleaved by where each call started (`textAt`); nil when the server sent no positions.
    public var parts: [DevTurnPart]? {
        guard let tools, !tools.isEmpty, tools.contains(where: { $0.textAt != nil }) else { return nil }
        let utf16 = text.utf16
        let total = utf16.count
        var out: [DevTurnPart] = []
        var pos = 0
        // UTF-16 offsets (the server counts in JS string units) snapped to whole characters, so an offset inside an
        // emoji or a "\r\n" never drops text
        var bounds: [(u: Int, i: String.Index)] = []
        var u = 0
        for i in text.indices { bounds.append((u, i)); u += text[i].utf16.count }
        bounds.append((u, text.endIndex))
        func index(at off: Int) -> (Int, String.Index) {
            bounds.first(where: { $0.u >= off }).map { ($0.u, $0.i) } ?? (total, text.endIndex)
        }
        func addText(upTo end: Int) {
            let (eu, ei) = index(at: min(max(end, pos), total))
            guard eu > pos else { return }
            let (_, si) = index(at: pos)
            let piece = String(text[si..<ei]).trimmingCharacters(in: .whitespacesAndNewlines)
            if !piece.isEmpty { out.append(.text(piece, pos)) }
            pos = eu
        }
        var group: [DevTool] = []
        var groupAt = -1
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

    public init(
        id: String,
        role: String,
        model: String? = nil,
        text: String,
        at: Date = .now,
        status: String? = nil,
        images: [DevImageRef]? = nil,
        attachments: [Attachment]? = nil
    ) {
        self.id = id; self.role = role; self.model = model; self.text = text; self.at = at; self.status = status
        self.images = images; self.attachments = attachments
    }

    enum CodingKeys: String, CodingKey { case id, role, model, vendor, text, at, status, diffStat, tools, images, attachments, from, review, usage, collabRole, to, permissions, proposals, ownerAsks, fromReport, interrupted, aborted
        case selfStarted = "self" }
    private enum AltKeys: String, CodingKey { case agentStarted, files, artifacts }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        func opt<T: Decodable>(_ k: CodingKeys) -> T? { try? c.decodeIfPresent(T.self, forKey: k) }
        id = opt(.id) ?? UUID().uuidString
        role = opt(.role) ?? "assistant"
        model = opt(.model); vendor = opt(.vendor)
        text = opt(.text) ?? ""
        at = opt(.at) ?? .now
        status = opt(.status); diffStat = opt(.diffStat); tools = opt(.tools); images = opt(.images)
        attachments = opt(.attachments)
        from = opt(.from); review = opt(.review); usage = opt(.usage)
        collabRole = opt(.collabRole); to = opt(.to); permissions = opt(.permissions); proposals = opt(.proposals); ownerAsks = opt(.ownerAsks)
        fromReport = opt(.fromReport)
        interrupted = opt(.interrupted)
        aborted = opt(.aborted)
        selfStarted = opt(.selfStarted)
        if let alt = try? decoder.container(keyedBy: AltKeys.self) {
            if selfStarted == nil { selfStarted = try? alt.decodeIfPresent(Bool.self, forKey: .agentStarted) }
            if attachments == nil {
                attachments = (try? alt.decodeIfPresent([Attachment].self, forKey: .files))
                    ?? (try? alt.decodeIfPresent([Attachment].self, forKey: .artifacts))
            }
        }
    }
}

public struct DevStudioList: Decodable, Sendable {
    public var hosts: [DevHost]
    public var models: [DevModel]
    public var repos: [DevRepo]
    public var sessions: [DevSession]
    public var nextCursor: String?
    public var total: Int?
    /// Sessions per source after filtering by host / query (for the filter chips).
    public var counts: [String: Int]?
    /// 개발 탭 projects (nil on servers that do not have them yet).
    public var projects: [DevProject]?
    enum CodingKeys: String, CodingKey { case hosts, models, repos, sessions, nextCursor, total, counts, projects }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        hosts = (try? c.decodeIfPresent([DevHost].self, forKey: .hosts)) ?? [DevHost(id: "server", label: "서버 맥", online: true)]
        models = (try? c.decodeIfPresent([DevModel].self, forKey: .models)) ?? []
        repos = (try? c.decodeIfPresent([DevRepo].self, forKey: .repos)) ?? []
        sessions = (try? c.decodeIfPresent([DevSession].self, forKey: .sessions)) ?? []
        nextCursor = try? c.decodeIfPresent(String.self, forKey: .nextCursor)
        total = try? c.decodeIfPresent(Int.self, forKey: .total)
        counts = try? c.decodeIfPresent([String: Int].self, forKey: .counts)
        projects = try? c.decodeIfPresent([DevProject].self, forKey: .projects)
    }
}

extension DevHost {
    public init(id: String, label: String, online: Bool) { self.id = id; self.label = label; self.online = online }
}

/// Dynamically recommended multi-model orchestration team for a root session.
public struct DevOrchestrationTeam: Codable, Sendable, Hashable {
    public var coordinator: String
    public var ui: [String]
    public var backend: [String]
    public var review: [String]
    public init(coordinator: String, ui: [String] = [], backend: [String] = [], review: [String] = []) {
        self.coordinator = coordinator; self.ui = ui; self.backend = backend; self.review = review
    }

    enum CodingKeys: String, CodingKey { case coordinator, ui, backend, review }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        coordinator = (try? c.decodeIfPresent(String.self, forKey: .coordinator)) ?? ""
        ui = (try? c.decodeIfPresent([String].self, forKey: .ui)) ?? []
        backend = (try? c.decodeIfPresent([String].self, forKey: .backend)) ?? []
        review = (try? c.decodeIfPresent([String].self, forKey: .review)) ?? []
    }
}

public struct DevSessionDetail: Decodable, Sendable {
    public var session: DevSession?
    public var models: [DevModel]?
    public var autoOrchestrate: Bool?
    public var recommendedTeam: DevOrchestrationTeam?

    public var isAutoOrchestrateEnabled: Bool {
        (session?.parentId == nil) && (autoOrchestrate ?? session?.autoOrchestrate ?? true)
    }

    public init(
        session: DevSession? = nil,
        models: [DevModel]? = nil,
        autoOrchestrate: Bool? = nil,
        recommendedTeam: DevOrchestrationTeam? = nil
    ) {
        self.session = session
        self.models = models
        self.autoOrchestrate = autoOrchestrate
        self.recommendedTeam = recommendedTeam
    }

    enum CodingKeys: String, CodingKey { case session, models, autoOrchestrate, recommendedTeam }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        session = try? c.decodeIfPresent(DevSession.self, forKey: .session)
        models = try? c.decodeIfPresent([DevModel].self, forKey: .models)
        autoOrchestrate = try? c.decodeIfPresent(Bool.self, forKey: .autoOrchestrate)
        recommendedTeam = try? c.decodeIfPresent(DevOrchestrationTeam.self, forKey: .recommendedTeam)
    }
}

public struct DevDiff: Decodable, Sendable {
    public struct File: Decodable, Sendable, Hashable, Identifiable {
        public var path: String
        public var status: String?
        public var additions: Int?
        public var deletions: Int?
        public var id: String { path }
    }
    public var stat: String?
    public var files: [File]?
    public var patch: String?
    public var truncated: Bool?
    public var git: DevGitStatus?

    enum CodingKeys: String, CodingKey { case stat, files, patch, truncated, git }

    public init(stat: String? = nil, files: [File]? = nil, patch: String? = nil, truncated: Bool? = nil, git: DevGitStatus? = nil) {
        self.stat = stat; self.files = files; self.patch = patch; self.truncated = truncated; self.git = git
    }

    /// Lenient decoding so a malformed or partial `git` payload never breaks the Changes tab (`files`/`patch`).
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        stat = try? c.decodeIfPresent(String.self, forKey: .stat)
        files = try? c.decodeIfPresent([File].self, forKey: .files)
        patch = try? c.decodeIfPresent(String.self, forKey: .patch)
        truncated = try? c.decodeIfPresent(Bool.self, forKey: .truncated)
        git = try? c.decodeIfPresent(DevGitStatus.self, forKey: .git)
    }
}

public struct DevPR: Decodable, Sendable, Hashable, Identifiable {
    public struct Checks: Decodable, Sendable, Hashable {
        public struct Item: Decodable, Sendable, Hashable { public var name: String; public var state: String; public var url: String? }
        public var state: String
        public var passed: Int?
        public var failed: Int?
        public var pending: Int?
        public var items: [Item]?
    }
    public var number: Int
    public var title: String
    public var state: String
    public var isDraft: Bool?
    public var url: String
    public var headRefName: String?
    public var baseRefName: String?
    public var author: String?
    public var reviewDecision: String?
    public var mergeable: String?
    public var updatedAt: Date?
    public var additions: Int?
    public var deletions: Int?
    public var checks: Checks?
    public var id: Int { number }
}

public struct DevPRList: Decodable, Sendable { public var prs: [DevPR] }

public struct DevSessionAttachInfo: Codable, Sendable, Hashable {
    public var cwd: String
    public var vendor: Vendor
    public var cliSessionId: String?
    public var command: String
    public var resumable: Bool

    public init(cwd: String, vendor: Vendor, cliSessionId: String? = nil, command: String, resumable: Bool = false) {
        self.cwd = cwd
        self.vendor = vendor
        self.cliSessionId = cliSessionId
        self.command = command
        self.resumable = resumable
    }
}

public struct DevPreview: Decodable, Sendable {
    public struct Simulator: Decodable, Sendable, Hashable, Identifiable {
        public var host: String
        public var udid: String
        public var name: String
        public var runtime: String?
        public var state: String?
        public var id: String { "\(host)/\(udid)" }
        public init(host: String, udid: String, name: String, runtime: String? = nil, state: String? = nil) {
            self.host = host; self.udid = udid; self.name = name; self.runtime = runtime; self.state = state
        }
    }
    public struct Web: Decodable, Sendable, Hashable, Identifiable {
        public var host: String
        public var port: Int
        public var url: String?
        public var title: String?
        public var cwd: String?
        public var command: String?
        public var id: String { "\(host)/\(port)" }
        public init(host: String, port: Int, url: String? = nil, title: String? = nil, cwd: String? = nil, command: String? = nil) {
            self.host = host; self.port = port; self.url = url; self.title = title; self.cwd = cwd; self.command = command
        }
    }
    public var simulators: [Simulator]
    public var web: [Web]
    public init(simulators: [Simulator] = [], web: [Web] = []) {
        self.simulators = simulators
        self.web = web
    }

    /// Picks the dev server most likely belonging to `session` (same host + exact/prefix cwd match, then same host, then first).
    public func bestWeb(for session: DevSession?) -> Web? {
        guard !web.isEmpty else { return nil }
        guard let session else { return web.first }
        let repo = session.repoPath.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        let sameHost = web.filter { $0.host == session.host }
        if !repo.isEmpty {
            if let exact = sameHost.first(where: { ($0.cwd ?? "").trimmingCharacters(in: CharacterSet(charactersIn: "/")) == repo }) {
                return exact
            }
            if let related = sameHost.first(where: { w in
                let c = (w.cwd ?? "").trimmingCharacters(in: CharacterSet(charactersIn: "/"))
                guard !c.isEmpty else { return false }
                return c.hasPrefix(repo + "/") || repo.hasPrefix(c + "/")
            }) {
                return related
            }
        }
        return sameHost.first ?? web.first
    }
}

public struct DevAttachResult: Decodable, Sendable {
    public var id: String
    public var url: String
    public var name: String?
    public var contentType: String?
    public var size: Int?
}

/// Events on `GET dev/stream`.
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
    /// The session's whole message queue (replaces the old one).
    case queue(sessionId: String, queue: [DevQueuedMessage])

    public static func parse(_ m: SSEMessage) -> DevStreamEvent? {
        guard let data = m.data.data(using: .utf8) else { return nil }
        let d = AXJSON.decoder
        struct S: Decodable { var sessionId: String; var status: String }
        struct T: Decodable { var turn: DevTurn }
        struct D: Decodable { var turnId: String; var text: String }
        struct To: Decodable { var turnId: String; var tool: DevTool }
        struct Se: Decodable { var session: DevSession }
        switch m.event {
        case "status": return (try? d.decode(S.self, from: data)).map { .status(sessionId: $0.sessionId, status: $0.status) }
        case "turn": return (try? d.decode(T.self, from: data)).map { .turn($0.turn) }
        case "delta": return (try? d.decode(D.self, from: data)).map { .delta(turnId: $0.turnId, text: $0.text) }
        case "tool": return (try? d.decode(To.self, from: data)).map { .tool(turnId: $0.turnId, tool: $0.tool) }
        case "session": return (try? d.decode(Se.self, from: data)).map { .session($0.session) }
        case "collab":
            struct C: Decodable { var sessionId: String; var collab: DevCollab }
            return (try? d.decode(C.self, from: data)).map { .collab(sessionId: $0.sessionId, collab: $0.collab) }
        case "permission":
            struct P: Decodable { var turnId: String; var permission: DevPermission }
            return (try? d.decode(P.self, from: data)).map { .permission(turnId: $0.turnId, permission: $0.permission) }
        case "proposal":
            struct P: Decodable { var turnId: String; var proposal: DevProposal }
            return (try? d.decode(P.self, from: data)).map { .proposal(turnId: $0.turnId, proposal: $0.proposal) }
        case "owner_ask":
            struct OA: Decodable { var turnId: String?; var ask: DevOwnerAsk }
            return (try? d.decode(OA.self, from: data)).map { .ownerAsk(turnId: $0.turnId ?? $0.ask.id, ask: $0.ask) }
        case "status_note":
            struct SN: Decodable { var sessionId: String; var message: String; var phase: String?; var progress: Int? }
            return (try? d.decode(SN.self, from: data)).map { .statusNote(sessionId: $0.sessionId, message: $0.message, phase: $0.phase, progress: $0.progress) }
        case "rate_limit":
            struct RL: Decodable { var reading: DevLiveRateLimitReading }
            if let wrapped = try? d.decode(RL.self, from: data) { return .rateLimit(wrapped.reading) }
            return (try? d.decode(DevLiveRateLimitReading.self, from: data)).map { .rateLimit($0) }
        case "queue":
            struct Q: Decodable { var sessionId: String; var queue: [DevQueuedMessage]? }
            return (try? d.decode(Q.self, from: data)).map { .queue(sessionId: $0.sessionId, queue: $0.queue ?? []) }
        default: return nil
        }
    }
}

/// Picks `@claude`, `@codex`, `@agy`, `@gemini`, `@opencode`, `@deepseek`, `@kimi`/`@moonshot`, `@grok`, `@cursor`, `@copilot`, `@qwen` or `@<model id>` mentions out of a prompt.
public enum Mentions {
    private static func normalizedHost(_ v: Vendor) -> Vendor { v == .gemini ? .agy : v }

    public static func targets(in prompt: String, models: [DevModel], participants: [String]) -> [String] {
        var out: [String] = []
        let words = prompt.split(whereSeparator: { $0.isWhitespace }).filter { $0.hasPrefix("@") }.map { $0.dropFirst().lowercased() }
        for w in words {
            if let exact = models.first(where: { $0.id.lowercased() == w }) { out.append(exact.id); continue }
            // Restrict mention lookup to canonical vendor names + short aliases to avoid false matches on generic words like @google/@xai/@alibaba.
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

/// Pure helper for repo plugin slash commands (`.ax/commands/*.md` & `.ax/plugin.yaml`):
/// normalizes leading `/`, deduplicates against built-ins, and resolves pick vs explicit submit behavior.
public enum RepoSlashCommands {
    public struct Item: Equatable, Sendable {
        public var name: String
        public var detail: String
        public var argsHint: String?
        public init(name: String, detail: String, argsHint: String? = nil) {
            self.name = name; self.detail = detail; self.argsHint = argsHint
        }
    }

    public enum Resolution: Equatable, Sendable {
        case prefill(String)
        case send(String)
    }

    public static func merge(commands: [DevRepoCommandSummary], excluding existingLowercased: Set<String>) -> [Item] {
        var seen = existingLowercased
        var out: [Item] = []
        for cmd in commands {
            let clean = cmd.name.trimmingCharacters(in: .whitespaces).drop(while: { $0 == "/" }).lowercased()
            guard !clean.isEmpty else { continue }
            let normalized = "/\(clean)"
            guard seen.insert(normalized).inserted else { continue }
            let hint = cmd.argsHint.map { " \($0)" } ?? ""
            out.append(Item(name: normalized, detail: "\(cmd.description)\(hint)", argsHint: cmd.argsHint))
        }
        return out
    }

    /// Selecting from suggestions prefills `"/cmd "` when `argsHint` is non-empty, otherwise sends immediately.
    /// Explicit submit (pressing Return/Send on `"/cmd"`) always sends directly so optional args never loop.
    public static func resolve(name: String, argsHint: String?, explicitSubmit: Bool) -> Resolution {
        if !explicitSubmit, let hint = argsHint, !hint.isEmpty {
            return .prefill("\(name) ")
        }
        return .send(name)
    }
}

extension DevTurn {
    /// An owner message shown at once while the server has not stored it yet.
    public var isLocal: Bool { id.hasPrefix("local-") }
}
