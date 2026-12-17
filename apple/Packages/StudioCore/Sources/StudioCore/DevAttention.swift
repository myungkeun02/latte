import Foundation

/// Unified "Needs You" attention item kind (`GET views/devstudio?attention=1`, Phase 1).
/// Mirrors server `AttentionKind` (`src/dev-studio/attention.ts`).
public enum DevAttentionKind: String, Codable, Sendable, CaseIterable, Hashable {
    case permission
    case ownerAsk = "owner_ask"
    case botTrigger = "bot_trigger"
    case mergeApproval = "merge_approval"
    case proposal
    case collabBlocked = "collab_blocked"
    case botWork = "bot_work"
    case interrupted
    case error
    case usageLimit = "usage_limit"
    case unknown

    public init(from decoder: Decoder) throws {
        let raw = (try? decoder.singleValueContainer().decode(String.self)) ?? ""
        self = DevAttentionKind(rawValue: raw) ?? .unknown
    }

    public var label: String {
        switch self {
        case .permission: "권한 승인"
        case .ownerAsk: "에이전트 질문"
        case .botTrigger: "봇 트리거 승인"
        case .mergeApproval: "PR 머지 승인"
        case .proposal: "하위 세션 제안"
        case .collabBlocked: "협업 확인"
        case .botWork: "봇 개발 확인"
        case .interrupted: "중단됨 · 재개"
        case .error: "오류"
        case .usageLimit: "한도 대기"
        case .unknown: "확인 필요"
        }
    }

    public var symbol: String {
        switch self {
        case .permission: "hand.raised.fill"
        case .ownerAsk: "questionmark.bubble.fill"
        case .botTrigger: "bolt.badge.clock.fill"
        case .mergeApproval: "arrow.triangle.merge"
        case .proposal: "arrow.triangle.branch"
        case .collabBlocked: "exclamationmark.bubble.fill"
        case .botWork: "person.badge.clock.fill"
        case .interrupted: "arrow.clockwise.circle.fill"
        case .error: "exclamationmark.triangle.fill"
        case .usageLimit: "hourglass.badge.exclamationmark"
        case .unknown: "bell.badge.fill"
        }
    }

    public var priority: Int {
        switch self {
        case .permission, .ownerAsk: 1
        case .botTrigger, .mergeApproval: 2
        case .proposal: 3
        case .collabBlocked: 4
        case .botWork: 5
        case .interrupted: 6
        case .error: 7
        case .usageLimit: 8
        case .unknown: 9
        }
    }
}

public struct DevAttentionItem: Decodable, Sendable, Hashable, Identifiable {
    public var id: String
    public var kind: DevAttentionKind
    public var urgent: Bool
    public var sessionId: String
    public var host: String?
    public var title: String
    public var repoName: String?
    public var detail: String
    public var at: Date
    public var atISO: String?
    public var refId: String?
    public var prUrl: String?
    public var resetsAt: Date?
    public var snoozedUntil: Date?

    public init(id: String, kind: DevAttentionKind, urgent: Bool, sessionId: String, host: String? = nil, title: String,
                repoName: String? = nil, detail: String, at: Date = .now, atISO: String? = nil, refId: String? = nil,
                prUrl: String? = nil, resetsAt: Date? = nil, snoozedUntil: Date? = nil) {
        self.id = id; self.kind = kind; self.urgent = urgent; self.sessionId = sessionId; self.host = host
        self.title = title; self.repoName = repoName; self.detail = detail; self.at = at; self.atISO = atISO
        self.refId = refId; self.prUrl = prUrl; self.resetsAt = resetsAt; self.snoozedUntil = snoozedUntil
    }

    enum CodingKeys: String, CodingKey {
        case id, kind, urgent, sessionId, host, title, repoName, detail, at, refId, prUrl, resetsAt, snoozedUntil
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        func opt<T: Decodable>(_ k: CodingKeys) -> T? { try? c.decodeIfPresent(T.self, forKey: k) }
        id = try c.decode(String.self, forKey: .id)
        kind = opt(.kind) ?? .unknown
        urgent = opt(.urgent) ?? false
        sessionId = opt(.sessionId) ?? ""
        host = opt(.host)
        title = opt(.title) ?? "개발 세션"
        repoName = opt(.repoName)
        detail = opt(.detail) ?? ""
        let rawAt: String? = opt(.at)
        atISO = rawAt
        at = rawAt.flatMap(AXJSON.parseDate) ?? opt(.at) ?? .distantPast
        refId = opt(.refId)
        prUrl = opt(.prUrl)
        resetsAt = opt(.resetsAt)
        snoozedUntil = opt(.snoozedUntil)
    }

    /// ISO-8601 timestamp sent back to the server as `itemAt` for snooze/dismiss freshness checks.
    public var itemAtString: String {
        atISO ?? ISO8601DateFormatter().string(from: at)
    }
}

public struct DevAttentionCounts: Decodable, Sendable, Hashable {
    public var total: Int
    public var urgent: Int
    public var snoozed: Int
    public var byKind: [String: Int]

    public init(total: Int = 0, urgent: Int = 0, snoozed: Int = 0, byKind: [String: Int] = [:]) {
        self.total = total; self.urgent = urgent; self.snoozed = snoozed; self.byKind = byKind
    }

    enum CodingKeys: String, CodingKey { case total, urgent, snoozed, byKind }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        total = (try? c.decodeIfPresent(Int.self, forKey: .total)) ?? 0
        urgent = (try? c.decodeIfPresent(Int.self, forKey: .urgent)) ?? 0
        snoozed = (try? c.decodeIfPresent(Int.self, forKey: .snoozed)) ?? 0
        byKind = (try? c.decodeIfPresent([String: Int].self, forKey: .byKind)) ?? [:]
    }
}

public struct DevAttentionSnapshot: Decodable, Sendable, Hashable {
    public var items: [DevAttentionItem]
    public var snoozed: [DevAttentionItem]
    public var counts: DevAttentionCounts
    public var generatedAt: Date?

    public init(items: [DevAttentionItem] = [], snoozed: [DevAttentionItem] = [], counts: DevAttentionCounts? = nil, generatedAt: Date? = .now) {
        self.items = items
        self.snoozed = snoozed
        self.counts = counts ?? Self.computeCounts(items: items, snoozed: snoozed)
        self.generatedAt = generatedAt
    }

    enum CodingKeys: String, CodingKey { case items, snoozed, counts, generatedAt }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        items = (try? c.decodeIfPresent([DevAttentionItem].self, forKey: .items)) ?? []
        snoozed = (try? c.decodeIfPresent([DevAttentionItem].self, forKey: .snoozed)) ?? []
        counts = (try? c.decodeIfPresent(DevAttentionCounts.self, forKey: .counts)) ?? Self.computeCounts(items: items, snoozed: snoozed)
        generatedAt = try? c.decodeIfPresent(Date.self, forKey: .generatedAt)
    }

    public static func computeCounts(items: [DevAttentionItem], snoozed: [DevAttentionItem]) -> DevAttentionCounts {
        var byKind: [String: Int] = [:]
        for item in items { byKind[item.kind.rawValue, default: 0] += 1 }
        return DevAttentionCounts(total: items.count, urgent: items.filter(\.urgent).count, snoozed: snoozed.count, byKind: byKind)
    }

    /// Returns a copy excluding items belonging to archived sessions, recomputing counts so badges stay consistent.
    public func excludingArchived(_ archived: Set<String>) -> DevAttentionSnapshot {
        guard !archived.isEmpty else { return self }
        let keptItems = items.filter { !archived.contains($0.sessionId) }
        let keptSnoozed = snoozed.filter { !archived.contains($0.sessionId) }
        if keptItems.count == items.count && keptSnoozed.count == snoozed.count { return self }
        return DevAttentionSnapshot(items: keptItems, snoozed: keptSnoozed, generatedAt: generatedAt)
    }

    /// Fallback synthesis when connected to an older server that doesn't serve `views/devstudio?attention=1`.
    public static func synthesize(from sessions: [DevSession], now: Date = .now) -> DevAttentionSnapshot {
        var out: [DevAttentionItem] = []
        let recentCutoff = now.addingTimeInterval(-24 * 3600)
        for s in sessions {
            if let w = s.waiting {
                let kind: DevAttentionKind = w.isProposal ? .proposal : w.isOwnerAsk ? .ownerAsk : .permission
                let detail = w.isProposal ? "하위 세션 제안: \(w.title)" : w.isOwnerAsk ? "에이전트 질문: \(w.title)" : "권한 승인 대기: \(w.title)"
                out.append(DevAttentionItem(
                    id: "\(kind.rawValue):\(s.id):\(w.id)",
                    kind: kind, urgent: true, sessionId: s.id, host: s.host, title: s.title, repoName: s.repoName,
                    detail: detail,
                    at: w.since ?? s.updatedAt, refId: w.id
                ))
            } else if let ask = s.latestAsk, ask.isPending {
                out.append(DevAttentionItem(
                    id: "owner_ask:\(ask.sessionId ?? s.id):\(ask.id)",
                    kind: .ownerAsk, urgent: ask.urgent == true, sessionId: ask.sessionId ?? s.id, host: ask.host ?? s.host,
                    title: ask.askerTitle ?? s.title, repoName: s.repoName,
                    detail: "에이전트 질문: \(ask.question)",
                    at: ask.at ?? s.updatedAt, refId: ask.id
                ))
            }
            if let c = s.collab, c.status == "needs_owner" {
                let isMerge = c.stage == "approval"
                out.append(DevAttentionItem(
                    id: "\(isMerge ? "merge_approval" : "collab_blocked"):\(s.id)",
                    kind: isMerge ? .mergeApproval : .collabBlocked,
                    urgent: true, sessionId: s.id, host: s.host, title: s.title, repoName: s.repoName,
                    detail: isMerge ? "PR 머지 승인을 기다려요." : "협업 파이프라인에 확인이 필요해요.",
                    at: s.updatedAt, refId: c.cardId, prUrl: c.prUrl
                ))
            }
            if let ul = s.usageLimit {
                out.append(DevAttentionItem(
                    id: "usage_limit:\(s.id)",
                    kind: .usageLimit, urgent: !ul.autoContinue, sessionId: s.id, host: s.host, title: s.title, repoName: s.repoName,
                    detail: ul.reason.isEmpty ? ul.compactLabel(now: now) : ul.reason,
                    at: ul.hitAt ?? s.updatedAt, resetsAt: ul.resetsAt
                ))
            }
            if s.resumable == true && !s.isBusy {
                out.append(DevAttentionItem(
                    id: "interrupted:\(s.id)",
                    kind: .interrupted, urgent: false, sessionId: s.id, host: s.host, title: s.title, repoName: s.repoName,
                    detail: "서버 재시작으로 중단됐어요. 이어서 재개할 수 있어요.",
                    at: s.updatedAt
                ))
            } else if !s.isBusy && s.usageLimit == nil && (s.status == "error" || s.lastTurnStatus == "error") && s.updatedAt >= recentCutoff {
                out.append(DevAttentionItem(
                    id: "error:\(s.id)",
                    kind: .error, urgent: false, sessionId: s.id, host: s.host, title: s.title, repoName: s.repoName,
                    detail: s.displayLine, at: s.updatedAt
                ))
            }
        }
        out.sort { ($0.kind.priority, -$0.at.timeIntervalSince1970, $0.id) < ($1.kind.priority, -$1.at.timeIntervalSince1970, $1.id) }
        return DevAttentionSnapshot(items: out, snoozed: [], generatedAt: now)
    }
}

/// Result of `POST views/devstudio/pruneWorktrees`.
public struct DevPruneWorktreesResult: Decodable, Sendable, Hashable {
    public struct Skipped: Decodable, Sendable, Hashable, Identifiable {
        public var path: String
        public var reason: String
        public var id: String { path }
        public var reasonLabel: String {
            switch reason {
            case "dirty": "커밋 안 된 변경 있음"
            case "unpushed": "푸시 안 된 커밋 있음"
            case "not_ax_worktree": "AX 워크트리 아님"
            default: "정리 실패"
            }
        }
    }
    public var removed: [String]
    public var skipped: [Skipped]
    enum CodingKeys: String, CodingKey { case removed, skipped }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        removed = (try? c.decodeIfPresent([String].self, forKey: .removed)) ?? []
        skipped = (try? c.decodeIfPresent([Skipped].self, forKey: .skipped)) ?? []
    }
}

/// Fleet-wide status rollup for the Dev tab overview (inspired by Orca's fleet status bar).
public struct DevFleetStats: Sendable, Hashable {
    public struct HostStat: Sendable, Hashable, Identifiable {
        public var host: DevHost
        public var total: Int
        public var working: Int
        public var needsYou: Int
        public var rateLimited: Int
        public var id: String { host.id }
    }

    public var onlineHosts: Int
    public var totalHosts: Int
    public var totalSessions: Int
    public var working: Int
    public var waitingOnWork: Int
    public var needsYou: Int
    public var rateLimited: Int
    public var resumable: Int
    public var failed: Int
    public var activeOrchestrations: Int
    public var hostStats: [HostStat]

    public static func compute(hosts: [DevHost], sessions: [DevSession], attention: DevAttentionSnapshot?, archived: Set<String> = [], now: Date = .now) -> DevFleetStats {
        let visible = sessions.filter { !archived.contains($0.id) }
        var working = 0, waitingOnWork = 0, rateLimited = 0, resumable = 0, failed = 0, activeOrch = 0
        for s in visible {
            switch s.phase(now: now) {
            case .working: working += 1
            case .waitingOnWork: waitingOnWork += 1
            case .needsYou: break
            case .rateLimited: rateLimited += 1
            case .failed: failed += 1
            case .idle: break
            }
            if s.resumable == true && !s.isActivelyBusy(now: now) { resumable += 1 }
            if s.orchestration?.isRunning == true { activeOrch += 1 }
        }
        let effective = (attention?.excludingArchived(archived)) ?? DevAttentionSnapshot.synthesize(from: visible, now: now)
        let needsCount = effective.counts.total
        let hostBySession = Dictionary(visible.map { ($0.id, $0.host) }, uniquingKeysWith: { a, _ in a })
        let perHost = hosts.map { h -> HostStat in
            let hs = visible.filter { $0.host == h.id }
            let attnForHost = effective.items.filter { item in
                let explicitHost = item.host.flatMap { $0.isEmpty ? nil : $0 }
                let prefixedHost = item.sessionId.contains("/") ? item.sessionId.split(separator: "/", maxSplits: 1).first.map(String.init) : nil
                let itemHost = explicitHost ?? hostBySession[item.sessionId] ?? prefixedHost ?? "server"
                return itemHost == h.id
            }.count
            let sessionNeeds = hs.filter { $0.phase(now: now) == .needsYou }.count
            return HostStat(
                host: h,
                total: hs.count,
                working: hs.filter { let p = $0.phase(now: now); return p == .working || p == .waitingOnWork }.count,
                needsYou: attention != nil ? attnForHost : max(attnForHost, sessionNeeds),
                rateLimited: hs.filter { $0.phase(now: now) == .rateLimited }.count
            )
        }
        return DevFleetStats(
            onlineHosts: hosts.filter(\.online).count,
            totalHosts: hosts.count,
            totalSessions: visible.count,
            working: working,
            waitingOnWork: waitingOnWork,
            needsYou: needsCount,
            rateLimited: rateLimited,
            resumable: resumable,
            failed: failed,
            activeOrchestrations: activeOrch,
            hostStats: perHost
        )
    }
}

/// Coordinator → Workers orchestration tree built from Dev Studio sessions (Phase 1 orchestration + sub-sessions).
public struct DevOrchestrationGroup: Sendable, Hashable, Identifiable {
    public var coordinator: DevSession
    public var summary: DevOrchestrationSummary?
    public var workers: [DevSession]
    public var id: String { coordinator.id }

    public var activeWorkers: Int { workers.filter { $0.phase().isLive }.count }
    public var isRunning: Bool { summary?.isRunning == true || coordinator.phase().isLive || activeWorkers > 0 }
    public var latestActivity: Date {
        workers.map(\.updatedAt).reduce(coordinator.updatedAt, max)
    }

    /// Safely indexes worker sessions by id (first wins on duplicate ids so views never trap).
    public static func indexWorkers(_ workers: [DevSession]) -> [String: DevSession] {
        Dictionary(workers.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
    }

    /// Returns worker sessions that are not linked from any task in `tasks`.
    public static func untrackedWorkers(tasks: [DevOrchestrationTask], workers: [DevSession]) -> [DevSession] {
        guard !tasks.isEmpty else { return workers }
        let tracked = Set(tasks.compactMap(\.normalizedWorkerSessionId))
        return workers.filter { !tracked.contains($0.id) }
    }

    /// Collects every coordinator session that owns an orchestration Run or has child worker sessions.
    public static func build(from sessions: [DevSession], archived: Set<String> = []) -> [DevOrchestrationGroup] {
        let visible = sessions.filter { !archived.contains($0.id) }
        var kidsByParent: [String: [DevSession]] = [:]
        for s in visible {
            if let p = s.parentId, p != s.id { kidsByParent[p, default: []].append(s) }
        }
        var groups: [DevOrchestrationGroup] = []
        for s in visible {
            let kids = (kidsByParent[s.id] ?? []).sorted { ($0.phase().isLive ? 1 : 0, $0.updatedAt) > ($1.phase().isLive ? 1 : 0, $1.updatedAt) }
            guard s.orchestration != nil || !kids.isEmpty else { continue }
            groups.append(DevOrchestrationGroup(coordinator: s, summary: s.orchestration, workers: kids))
        }
        return groups.sorted { ($0.isRunning ? 1 : 0, $0.summary != nil ? 1 : 0, $0.latestActivity) > ($1.isRunning ? 1 : 0, $1.summary != nil ? 1 : 0, $1.latestActivity) }
    }
}
