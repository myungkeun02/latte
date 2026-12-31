import Foundation
import Observation

/// The 개발 tab: every coding session on both Macs, live turns, PRs, diffs and previews.
@MainActor @Observable
public final class DevStore {
    public internal(set) var hosts: [DevHost] = [] { didSet { invalidateOpenAsksIndex() } }
    public private(set) var models: [DevModel] = []
    public private(set) var repos: [DevRepo] = []
    public private(set) var projects: [DevProject] = []
    public private(set) var sessions: [DevSession] = [] { didSet { invalidateOpenAsksIndex() } }
    public private(set) var nextCursor: String?
    public private(set) var total = 0
    public private(set) var counts: [String: Int] = [:]
    public private(set) var loading = false
    public private(set) var loadedOnce = false
    public private(set) var listFiltered = false
    public var error: String?
    public private(set) var openFailed: [String: String] = [:]

    public var query = ""
    public var sourceFilter: String? = nil
    public var hostFilter: String? = nil { didSet { invalidateOpenAsksIndex() } }
    public var showHidden = false

    public internal(set) var details: [String: DevSession] = [:] { didSet { invalidateOpenAsksIndex() } }
    public private(set) var prs: [String: [DevPR]] = [:]
    public private(set) var diffs: [String: DevDiff] = [:]
    public private(set) var preview: DevPreview?
    public private(set) var diffAnnotations: [String: [DiffAnnotation]] = [:]
    public private(set) var fanouts: [DevFanoutGroup] = []
    public private(set) var fanoutCompares: [String: DevFanoutCompare] = [:]
    public private(set) var fanoutCompareErrors: [String: String] = [:]
    public private(set) var issuesByKey: [String: DevIssueList] = [:]
    public private(set) var issuesErrors: [String: String] = [:]
    public internal(set) var org = DevOrg() { didSet { invalidateOpenAsksIndex() } }
    public internal(set) var attention: DevAttentionSnapshot?
    public internal(set) var openAsks: [DevOwnerAsk] = [] { didSet { invalidateOpenAsksIndex() } }
    public internal(set) var sessionAsks: [String: [DevOwnerAsk]] = [:] { didSet { invalidateOpenAsksIndex() } }
    public private(set) var lastAskError: String?
    public internal(set) var usageSnapshot: UsageReport?
    public internal(set) var sessionUsage: [String: UsageSessionRow] = [:]
    public internal(set) var dailyUsageSnapshot: UsageReport?
    public internal(set) var usageReportsByPeriod: [String: UsageReport] = [:]
    public internal(set) var cachedPurposeLabels: [String: String] = [:]
    public internal(set) var liveRateLimits: [String: DevLiveRateLimitReading] = [:]
    public internal(set) var usageUpdatedAt: Date?
    public internal(set) var usageRefreshError: String?
    public private(set) var refreshingUsage = false
    public private(set) var pingingHosts = false
    public private(set) var answeringAskIds: Set<String> = []
    public internal(set) var pendingInjections: [String: [DevPendingInjection]] = [:]
    public var composerDraftText: [String: String] = [:]
    public var composerDraftFiles: [String: [DevDraftAttachment]] = [:]
    public var composerDraftSelection: [String: DevComposerSelectionDraft] = [:]
    public var askDrafts: [String: DevOwnerAskAnswer] = [:]
    public var sentNonce: [String: Int] = [:]

    public static let maxCachedDraftSessions = 20
    public static let maxCachedAskDrafts = 100
    public static let maxCachedDetails = 40
    public static let maxCachedDiffs = 30
    public static let maxCachedPRs = 30
    public static let maxCachedIssueLists = 30
    public static let maxCachedFanoutCompares = 20
    static let keepLive = 4
    static let legacyProjectPaths: [String: [String]] = [:]

    @ObservationIgnored private var draftTextOrder: [String] = []
    @ObservationIgnored private var draftFilesOrder: [String] = []
    @ObservationIgnored private var draftSelectionOrder: [String] = []
    @ObservationIgnored private var askDraftOrder: [String] = []
    @ObservationIgnored private var detailsOrder: [String] = []
    @ObservationIgnored private var diffsOrder: [String] = []
    @ObservationIgnored private var prsOrder: [String] = []
    @ObservationIgnored private var issuesOrder: [String] = []
    @ObservationIgnored private var fanoutComparesOrder: [String] = []
    @ObservationIgnored private var openedOrder: [String] = []

    private var openAsksRevision: UInt64 = 0
    private struct EffectiveOpenAsksIndex {
        var all: [DevOwnerAsk]
        var bySession: [String: [DevOwnerAsk]]
        var rawBySession: [String: [DevOwnerAsk]]
    }
    @ObservationIgnored private var cachedOpenAsksIndex: EffectiveOpenAsksIndex?
    private func invalidateOpenAsksIndex() { cachedOpenAsksIndex = nil; openAsksRevision &+= 1 }

    @ObservationIgnored private var listStream: Task<Void, Never>?
    @ObservationIgnored private var listStreamId: UUID?
    @ObservationIgnored private var usageRefreshTask: Task<Void, Never>?
    @ObservationIgnored var lastUsageRefreshAt: Date = .distantPast
    @ObservationIgnored var lastUsageSnapshotFetchedAt: Date = .distantPast
    @ObservationIgnored var lastPingAt: Date = .distantPast
    @ObservationIgnored private var reconnectGen = 0
    @ObservationIgnored var loadingUsage = false
    @ObservationIgnored public private(set) var isAppActive = true
    @ObservationIgnored private var activeWaiters: [UUID: CheckedContinuation<Void, Never>] = [:]
    @ObservationIgnored var lastEventIds: [String: String] = [:]
    @ObservationIgnored internal private(set) var usageChipsGen = 0
    @ObservationIgnored private var sessionUsageGen = 0
    @ObservationIgnored private var lastUsageChipsFetchAt: Date = .distantPast
    @ObservationIgnored private var lastUsageChipsAttemptAt: Date = .distantPast
    @ObservationIgnored private var lastSseUsageChipsRefreshAt: Date = .distantPast
    @ObservationIgnored private var usageChipsPollObservers = 0
    @ObservationIgnored private var usageChipsPollTask: Task<Void, Never>?
    @ObservationIgnored private var lastUsageChipsToken: String?
    @ObservationIgnored private var hasInitializedUsageToken = false
    private struct ConnectionIdentity: Equatable { var baseURL: URL; var deviceId: String; var token: String }
    @ObservationIgnored private var lastConnectionIdentity: ConnectionIdentity?

    @ObservationIgnored private var reloadGen = 0
    @ObservationIgnored private var listRequestGen = 0
    @ObservationIgnored private var attentionGen = 0
    @ObservationIgnored private var asksGen = 0
    @ObservationIgnored private var asksLoadedFromServer = false { didSet { invalidateOpenAsksIndex() } }
    @ObservationIgnored private var asksLoadedAllHosts = false { didSet { invalidateOpenAsksIndex() } }
    @ObservationIgnored private var asksLoadedHosts: Set<String> = [] { didSet { invalidateOpenAsksIndex() } }
    @ObservationIgnored private var askLiveSeq = 0
    @ObservationIgnored private var askLiveTouched: [String: Int] = [:]
    @ObservationIgnored private var locallyExpiredAskIds: Set<String> = [] { didSet { invalidateOpenAsksIndex() } }
    @ObservationIgnored private var loadingMore = false
    @ObservationIgnored private var loadingEarlierIds: Set<String> = []
    @ObservationIgnored private var resyncingSessionIds: Set<String> = []
    @ObservationIgnored private var lastSessionResyncAt: [String: Date] = [:]
    @ObservationIgnored private var shownQuery: [String: String]?
    @ObservationIgnored var orgVersion = 0
    @ObservationIgnored var orgSaving = 0
    @ObservationIgnored var orgSerialTask: Task<Void, Never>?
    @ObservationIgnored private var summaryRequests: [String: UUID] = [:]
    @ObservationIgnored private var sessionStreams: [String: Task<Void, Never>] = [:]
    @ObservationIgnored private var sessionStreamIds: [String: UUID] = [:]
    @ObservationIgnored var connectionGen = 0
    @ObservationIgnored private var requestSeq = 0
    @ObservationIgnored private var openLoadGen: [String: Int] = [:]
    @ObservationIgnored private var fanoutCompareGen: [String: Int] = [:]
    @ObservationIgnored private var issuesLoadGen: [String: Int] = [:]
    @ObservationIgnored private var diffLoadGen: [String: Int] = [:]
    @ObservationIgnored private var prLoadGen: [String: Int] = [:]
    @ObservationIgnored private var fanoutsGen = 0
    @ObservationIgnored var listRetryDelay: Duration = .seconds(1)
    @ObservationIgnored var sessionRetryDelay: Duration = .seconds(1)
    @ObservationIgnored var v1PollDelay: Duration? = nil
    @ObservationIgnored public var onSessionsChanged: (([DevSession]) -> Void)?
    @ObservationIgnored public var onSessionDone: ((DevSession) -> Void)?
    @ObservationIgnored var client: () -> APIClient?
    @ObservationIgnored let usesScopedListCache: Bool
    @ObservationIgnored private let customDiskCacheURL: URL?
    @ObservationIgnored private let usesScopedAnnotations: Bool
    @ObservationIgnored private let customAnnotationsStoreURL: URL?

    private func nextRequestSeq() -> Int { requestSeq += 1; return requestSeq }
    private static func isCancellation(_ error: Error) -> Bool {
        error is CancellationError || (error as? URLError)?.code == .cancelled || Task.isCancelled
    }

    public init(client: @escaping () -> APIClient?, cacheURL: URL? = DevStore.cacheURL, annotationsCacheURL: URL? = nil) {
        self.client = client
        self.usesScopedListCache = (cacheURL == DevStore.cacheURL)
        self.customDiskCacheURL = usesScopedListCache ? nil : cacheURL
        self.usesScopedAnnotations = (annotationsCacheURL == DevStore.defaultAnnotationsURL)
        self.customAnnotationsStoreURL = usesScopedAnnotations ? nil : annotationsCacheURL
        if let cfg = client()?.config {
            lastConnectionIdentity = ConnectionIdentity(baseURL: cfg.baseURL, deviceId: cfg.deviceId, token: cfg.token)
            if usesScopedListCache { DevWorkspaceLayoutStore.shared.setScope(AppStore.cacheScope(cfg)) }
        }
        if let resolvedCache = effectiveDiskCacheURL,
           let data = try? Data(contentsOf: resolvedCache),
           let env = try? AXJSON.decoder.decode(ViewEnvelope<DevStudioList>.self, from: data) {
            let list = env.data
            hosts = list.hosts; models = list.models; repos = list.repos; sessions = list.sessions
            total = list.total ?? list.sessions.count; projects = list.projects ?? []
            counts = list.counts ?? [:]; loadedOnce = !list.sessions.isEmpty
        }
        loadScopedAnnotationsFromDisk()
    }

    // MARK: - Scoped Disk Cache URLs

    public static var cacheURL: URL { cacheURL(for: "default") }
    public static func cacheURL(for scope: String) -> URL {
        let safe = scope.isEmpty ? "default" : scope
        return (FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first ?? URL(fileURLWithPath: NSTemporaryDirectory()))
            .appending(path: "ax-studio-dev-list-\(safe).json")
    }

    public static var defaultAnnotationsURL: URL { defaultAnnotationsURL(for: "default") }
    public static func defaultAnnotationsURL(for scope: String) -> URL {
        let fm = FileManager.default
        let base = fm.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? fm.urls(for: .cachesDirectory, in: .userDomainMask).first
            ?? URL(fileURLWithPath: NSTemporaryDirectory())
        let dir = base.appending(path: Bundle.main.bundleIdentifier ?? "dev.axstudio.app", directoryHint: .isDirectory)
        try? fm.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir.appending(path: "ax-studio-diff-annotations-\(scope.isEmpty ? "default" : scope).json")
    }

    var effectiveDiskCacheURL: URL? {
        usesScopedListCache ? client().map { Self.cacheURL(for: AppStore.cacheScope($0.config)) } : customDiskCacheURL
    }
    var effectiveAnnotationsURL: URL? {
        usesScopedAnnotations ? client().map { Self.defaultAnnotationsURL(for: AppStore.cacheScope($0.config)) } : customAnnotationsStoreURL
    }

    private func loadScopedAnnotationsFromDisk() {
        if let url = effectiveAnnotationsURL, let data = try? Data(contentsOf: url),
           let saved = try? AXJSON.decoder.decode([String: [DiffAnnotation]].self, from: data) {
            diffAnnotations = saved
        }
    }

    func persistAnnotations() {
        guard var url = effectiveAnnotationsURL, let data = try? AXJSON.encoder.encode(diffAnnotations) else { return }
        try? FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        try? data.write(to: url, options: .atomic)
        var values = URLResourceValues(); values.isExcludedFromBackup = true
        try? url.setResourceValues(values)
    }

    // MARK: - Generic Internal Helpers (LRU, Session Mutation, Actions, Guarded Views)

    private func setLRU<V>(_ value: V?, for key: String, storage: inout [String: V], order: inout [String], max: Int, onEvict: ((String) -> Void)? = nil) {
        order.removeAll { $0 == key }
        guard let value else { storage.removeValue(forKey: key); return }
        storage[key] = value
        order.append(key)
        while order.count > max {
            let victim = order.removeFirst()
            storage.removeValue(forKey: victim)
            onEvict?(victim)
        }
    }

    private func touchDetailCache(_ id: String) {
        detailsOrder.removeAll { $0 == id }
        detailsOrder.append(id)
        while details.count > Self.maxCachedDetails {
            guard let victim = detailsOrder.first(where: { !openedOrder.contains($0) && sessionStreams[$0] == nil && $0 != id }) else { break }
            detailsOrder.removeAll { $0 == victim }
            details.removeValue(forKey: victim)
        }
    }

    /// Mutates a session in both `details[id]` and `sessions[i]` if present.
    @discardableResult
    private func mutateSession(_ id: String, publishRow: Bool = false, _ body: (inout DevSession) -> Void) -> Bool {
        if var d = details[id] { body(&d); details[id] = d }
        guard let i = sessions.firstIndex(where: { $0.id == id }) else { return false }
        body(&sessions[i])
        if publishRow { publish() }
        return true
    }

    private func performDevAction<T: Decodable>(_ action: String, _ body: [String: JSONValue], key: String? = nil, as type: T.Type = T.self) async -> T? {
        guard let r = await act(action, body) else { return nil }
        return (key.flatMap { r[$0] } ?? r).decode(type)
    }

    private func applyDetailSnapshot(_ id: String, _ raw: DevSession, keepPages: Bool = true) {
        let clean = normalizedSession(raw)
        details[id] = keepPages ? Self.keepingEarlierPages(old: details[id], page: clean) : clean
        touchDetailCache(id)
        reapplyLocalAskExpiry(id)
    }

    // MARK: - Computed Views & Queries

    public var isV2: Bool { loadedOnce && hosts.count > 0 && sessions.contains { $0.participants.count > 0 } }
    public var running: [DevSession] { sessions.filter { $0.isActivelyBusy() && !org.isArchived($0.id) } }
    public var waiting: [DevSession] { sessions.filter { $0.waiting != nil && !org.isArchived($0.id) }.sorted { $0.updatedAt > $1.updatedAt } }
    public var effectiveAttention: DevAttentionSnapshot {
        let archived = Set(org.archived)
        return attention?.excludingArchived(archived) ?? DevAttentionSnapshot.synthesize(from: sessions.filter { !archived.contains($0.id) })
    }
    public var attentionCount: Int { effectiveAttention.counts.total }
    public var effectiveOpenAsks: [DevOwnerAsk] { effectiveOpenAsksIndex.all }

    private var effectiveOpenAsksIndex: EffectiveOpenAsksIndex {
        _ = openAsksRevision
        if let cached = cachedOpenAsksIndex { return cached }
        let built = buildEffectiveOpenAsksIndex()
        cachedOpenAsksIndex = built
        return built
    }

    private func enrichAsk(_ raw: DevOwnerAsk, sid: String?, host: String?, title: String? = nil, isParent: Bool = false) -> DevOwnerAsk {
        var e = raw
        if e.sessionId == nil { e.sessionId = sid }
        if e.host == nil { e.host = host }
        if let title {
            if e.askerTitle == nil && e.sessionId == sid { e.askerTitle = title }
            if isParent && e.parentSessionId == sid && e.parentTitle == nil { e.parentTitle = title }
        }
        return e
    }

    private func buildEffectiveOpenAsksIndex() -> EffectiveOpenAsksIndex {
        let archived = Set(org.archived)
        var byId: [String: DevOwnerAsk] = [:]
        var settledIds = Set<String>()
        for list in sessionAsks.values { for a in list where !a.isPending { settledIds.insert(a.id) } }
        for d in details.values {
            for a in d.ownerAsks ?? [] where !a.isPending { settledIds.insert(a.id) }
            for t in d.turns ?? [] { for a in t.ownerAsks ?? [] where !a.isPending { settledIds.insert(a.id) } }
        }
        let openIds = Set(openAsks.lazy.filter(\.isPending).map(\.id))
        settledIds.subtract(locallyExpiredAskIds.intersection(openIds))

        func admissible(_ a: DevOwnerAsk) -> Bool { openIds.contains(a.id) || !asksAuthoritative(for: askHost(a)) }
        func insert(_ raw: DevOwnerAsk) {
            guard raw.isPending, !settledIds.contains(raw.id) else { return }
            if let sid = raw.sessionId, archived.contains(sid) { return }
            if let pid = raw.parentSessionId, archived.contains(pid), raw.sessionId == nil { return }
            if let hf = hostFilter, let h = raw.host, !h.isEmpty, h != hf { return }
            byId[raw.id] = byId[raw.id].map { Self.preferRicherAsk($0, raw) } ?? raw
        }

        for a in openAsks { insert(a) }
        for s in sessions where !archived.contains(s.id) {
            if let latest = s.latestAsk, latest.isPending {
                let e = enrichAsk(latest, sid: s.id, host: s.host, title: s.title, isParent: true)
                if admissible(e) { insert(e) }
            } else if !asksAuthoritative(for: s.host), let w = s.waiting, w.isOwnerAsk, !w.id.isEmpty,
                      byId[w.id] == nil, !locallyExpiredAskIds.contains(w.id) {
                if let loaded = details[s.id]?.turns?.lazy.compactMap({ $0.ownerAsks?.first(where: { $0.id == w.id }) }).first {
                    insert(enrichAsk(loaded, sid: s.id, host: s.host, title: s.title))
                } else {
                    insert(DevOwnerAsk(id: w.id, question: w.title, allowText: true, urgent: false, state: "pending",
                                       sessionId: s.id, askerTitle: s.title, host: s.host, at: w.since ?? s.updatedAt))
                }
            }
        }
        for (sid, d) in details where !archived.contains(sid) {
            let all = (d.ownerAsks ?? []) + (d.turns ?? []).flatMap { $0.ownerAsks ?? [] }
            for a in all where a.isPending {
                let e = enrichAsk(a, sid: sid, host: d.host, title: d.title)
                if admissible(e) { insert(e) }
            }
        }

        let sorted = byId.values.sorted { a, b in
            let ua = a.urgent == true ? 0 : 1, ub = b.urgent == true ? 0 : 1
            if ua != ub { return ua < ub }
            let ta = a.at ?? .distantPast, tb = b.at ?? .distantPast
            return ta != tb ? ta > tb : a.id < b.id
        }
        var bySession: [String: [DevOwnerAsk]] = [:], rawBySession: [String: [DevOwnerAsk]] = [:], rawSeen: [String: Set<String>] = [:]
        for ask in sorted {
            if let sid = ask.sessionId, !sid.isEmpty { bySession[sid, default: []].append(ask) }
            if let pid = ask.parentSessionId, !pid.isEmpty, pid != ask.sessionId { bySession[pid, default: []].append(ask) }
        }
        for ask in openAsks where ask.isPending {
            for target in [ask.sessionId, ask.parentSessionId == ask.sessionId ? nil : ask.parentSessionId].compactMap({ $0 }) where !target.isEmpty {
                if rawSeen[target, default: []].insert(ask.id).inserted { rawBySession[target, default: []].append(ask) }
            }
        }
        return EffectiveOpenAsksIndex(all: sorted, bySession: bySession, rawBySession: rawBySession)
    }

    public func openAsks(for sessionId: String) -> [DevOwnerAsk] { effectiveOpenAsksIndex.bySession[sessionId] ?? [] }
    private func rawOpenAsks(for sessionId: String) -> [DevOwnerAsk] { effectiveOpenAsksIndex.rawBySession[sessionId] ?? [] }

    public func openAskCount(for s: DevSession) -> Int {
        let effective = openAsks(for: s.id).count
        return asksAuthoritative(for: s.host) ? max(effective, rawOpenAsks(for: s.id).count) : max(s.openAskCount, effective)
    }

    public func latestOpenAsk(for s: DevSession) -> DevOwnerAsk? {
        if let first = openAsks(for: s.id).first { return first }
        if asksAuthoritative(for: s.host) { return rawOpenAsks(for: s.id).first }
        if let latest = s.latestAsk, latest.isPending { return latest }
        if let w = s.waiting, w.isOwnerAsk {
            return DevOwnerAsk(id: w.id, question: w.title, sessionId: s.id, askerTitle: s.title, host: s.host, at: w.since ?? s.updatedAt)
        }
        return nil
    }

    func askHost(_ a: DevOwnerAsk) -> String? {
        if let h = a.host, !h.isEmpty { return h }
        for sid in [a.sessionId, a.parentSessionId].compactMap({ $0 }) where !sid.isEmpty {
            if let h = session(sid)?.host, !h.isEmpty { return h }
            if let slash = sid.firstIndex(of: "/"), slash != sid.startIndex { return String(sid[..<slash]) }
        }
        return nil
    }

    func asksAuthoritative(for host: String?) -> Bool {
        guard asksLoadedFromServer else { return false }
        guard let host, !host.isEmpty else { return asksLoadedAllHosts }
        if hosts.contains(where: { $0.id == host && !$0.online }) { return false }
        return asksLoadedAllHosts || asksLoadedHosts.contains(host)
    }

    public func extraAsks(for sessionId: String) -> [DevOwnerAsk] {
        let inTurns = Set((details[sessionId]?.turns ?? []).flatMap { ($0.ownerAsks ?? []).map(\.id) })
        var byId: [String: DevOwnerAsk] = [:]
        func merge(_ raw: DevOwnerAsk) {
            guard !inTurns.contains(raw.id) else { return }
            var ask = raw
            if ask.isPending && locallyExpiredAskIds.contains(ask.id) { ask.state = "expired" }
            byId[ask.id] = byId[ask.id].map { Self.preferRicherAsk($0, ask) } ?? ask
        }
        for a in (sessionAsks[sessionId] ?? []) + (details[sessionId]?.ownerAsks ?? []) + openAsks(for: sessionId) { merge(a) }
        if let latest = session(sessionId)?.latestAsk, latest.isPending {
            let e = enrichAsk(latest, sid: sessionId, host: session(sessionId)?.host)
            if openAsks.contains(where: { $0.id == latest.id }) || !asksAuthoritative(for: askHost(e)) { merge(latest) }
        }
        return byId.values.sorted {
            let ta = $0.at ?? .distantPast, tb = $1.at ?? .distantPast
            return ta != tb ? ta < tb : $0.id < $1.id
        }
    }

    private static func preferRicherAsk(_ a: DevOwnerAsk, _ b: DevOwnerAsk) -> DevOwnerAsk {
        let (primary, secondary): (DevOwnerAsk, DevOwnerAsk)
        if a.isPending != b.isPending {
            (primary, secondary) = a.isPending ? (b, a) : (a, b)
        } else {
            let score: (DevOwnerAsk) -> Int = { ($0.options?.count ?? 0) + ($0.askerTitle != nil ? 2 : 0) + ($0.parentSessionId != nil ? 2 : 0) + ($0.resolvedAnswer != nil ? 3 : 0) }
            (primary, secondary) = score(b) >= score(a) ? (b, a) : (a, b)
        }
        var out = primary
        if out.options?.isEmpty != false { out.options = secondary.options }
        out.allowText = out.allowText ?? secondary.allowText
        out.urgent = out.urgent ?? secondary.urgent
        out.answer = out.answer ?? secondary.answer
        out.choice = out.choice ?? secondary.choice
        out.sessionId = out.sessionId ?? secondary.sessionId
        out.askerTitle = out.askerTitle ?? secondary.askerTitle
        out.parentSessionId = out.parentSessionId ?? secondary.parentSessionId
        out.parentTitle = out.parentTitle ?? secondary.parentTitle
        out.host = out.host ?? secondary.host
        out.model = out.model ?? secondary.model
        out.at = out.at ?? secondary.at
        out.answeredAt = out.answeredAt ?? secondary.answeredAt
        out.expiresAt = out.expiresAt ?? secondary.expiresAt
        return out
    }

    public func fleetStats(now: Date = .now) -> DevFleetStats {
        DevFleetStats.compute(hosts: hosts, sessions: sessions, attention: attention, archived: Set(org.archived), now: now)
    }
    public var orchestrationGroups: [DevOrchestrationGroup] { DevOrchestrationGroup.build(from: sessions, archived: Set(org.archived)) }
    public var todayTokens: Double {
        dailyUsageSnapshot?.todayWindow?.totalTokens ?? dailyUsageSnapshot?.totalTokens ?? usageSnapshot?.todayWindow?.totalTokens ?? 0
    }
    public func usageStatusBar(now: Date = .now) -> UsageStatusBarSnapshot {
        let freshest = (dailyUsageSnapshot != nil && (usageSnapshot == nil || lastUsageChipsFetchAt > lastUsageSnapshotFetchedAt))
            ? dailyUsageSnapshot : (usageSnapshot ?? dailyUsageSnapshot)
        return UsageStatusBarSnapshot.build(report: freshest, liveReadings: liveRateLimits, now: now)
    }
    public func usageChipsSnapshot(fallbackReport: UsageReport? = nil, isOnline: Bool = true, now: Date = .now) -> UsageChipsSnapshot {
        UsageChipsSnapshot.build(dailyReport: dailyUsageSnapshot, fallbackReport: fallbackReport ?? usageSnapshot,
                                 liveReadings: liveRateLimits, updatedAt: usageUpdatedAt, isOnline: isOnline,
                                 hasRefreshError: usageRefreshError != nil, now: now)
    }
    public func usageForSession(_ id: String) -> (tokens: Double, inputTokens: Double, estKrw: Double, cacheRead: Double, turns: Int)? {
        if let r = sessionUsage[id], r.totalTokens > 0 || r.estKrw > 0 { return (r.totalTokens, r.inputTokens, r.estKrw, r.cacheReadTokens, r.turns) }
        if let l = details[id]?.loadedUsageTotals {
            return (Double(l.input + l.output), Double(l.input), l.estKrw > 0 ? l.estKrw : l.costUsd * 1400, Double(l.cacheRead), l.turnsWithUsage)
        }
        return nil
    }

    public func model(_ id: String) -> DevModel? { models.first { $0.id == id } }
    public func host(_ id: String) -> DevHost? { hosts.first { $0.id == id } }
    public func session(_ id: String) -> DevSession? { details[id] ?? sessions.first { $0.id == id } }
    public func children(of id: String) -> [DevSession] { sessions.filter { $0.parentId == id }.sorted { $0.updatedAt > $1.updatedAt } }

    public func workProgress(of s: DevSession, now: Date = .now) -> DevWorkProgress? {
        let kids = sessions.filter { $0.parentId == s.id && $0.id != s.id && !org.isArchived($0.id) }
        let run = s.orchestration
        let inRun = Set(run?.tasks.compactMap(\.normalizedWorkerSessionId) ?? [])
        let extra = run?.tasks.isEmpty == true ? [] : kids.filter { !inRun.contains($0.id) }
        guard run != nil || !extra.isEmpty else { return nil }
        let phases = extra.map { $0.phase(now: now) }
        return DevWorkProgress(
            done: (run?.done ?? 0) + zip(extra, phases).filter { $1 == .idle && $0.resumable != true }.count,
            total: (run?.total ?? 0) + extra.count,
            busy: (run?.isRunning ?? false) || phases.contains { $0 != .idle && $0 != .failed },
            failed: (run?.failed ?? 0) > 0 || phases.contains(.failed))
    }

    // MARK: - List & Summaries

    public func reload() async {
        guard let client = client() else { return }
        reloadGen += 1; listRequestGen += 1
        let gen = reloadGen
        loading = true
        defer { if gen == reloadGen { loading = false } }
        let q = listQuery(cursor: nil)
        do {
            let (data, list) = try await fetchList(client, q)
            guard gen == reloadGen else { return }
            listFiltered = q["q"] != nil || q["source"] != nil || q["host"] != nil
            apply(list, append: false, keepLoaded: q == shownQuery)
            shownQuery = q
            if let cacheURL = effectiveDiskCacheURL, query.isEmpty && sourceFilter == nil && hostFilter == nil && !showHidden {
                try? data.write(to: cacheURL, options: .atomic)
            }
            error = nil; loadedOnce = true
            if listStream == nil { startListStream() }
            if usageRefreshTask == nil { usageRefreshTask = Task { [weak self] in await self?.runUsageRefreshLoop() } }
        } catch is CancellationError {
        } catch {
            if gen == reloadGen { self.error = error.localizedDescription }
        }
    }

    public func loadMore() async {
        guard let client = client(), let cursor = nextCursor, !loading, !loadingMore else { return }
        loadingMore = true; defer { loadingMore = false }
        let gen = reloadGen
        if let list: DevStudioList = try? await client.view("devstudio", query: listQuery(cursor: cursor)), gen == reloadGen { apply(list, append: true) }
    }

    func fetchList(_ client: APIClient, _ q: [String: String]) async throws -> (Data, DevStudioList) {
        let (data, response) = try await client.perform(client.request(client.url("views/devstudio", query: q)))
        try client.check(response, data)
        do { return (data, try AXJSON.decoder.decode(ViewEnvelope<DevStudioList>.self, from: data).data) }
        catch { throw APIError.decoding(String(describing: error)) }
    }

    func listQuery(cursor: String?) -> [String: String] {
        var q = ["limit": "60"]
        if let cursor { q["cursor"] = cursor }
        if !query.isEmpty { q["q"] = query }
        if let s = sourceFilter { q["source"] = s }
        if let h = hostFilter { q["host"] = h }
        if showHidden { q["all"] = "1" }
        return q
    }

    private func normalizedSession(_ s: DevSession) -> DevSession {
        guard !s.isRunning, s.statusNote != nil else { return s }
        var copy = s; copy.statusNote = nil; return copy
    }

    func apply(_ list: DevStudioList, append: Bool, keepLoaded: Bool = false) {
        if !list.hosts.isEmpty { hosts = list.hosts }
        if !list.models.isEmpty { models = list.models }
        if !list.repos.isEmpty || !append { repos = list.repos }
        if let p = list.projects { projects = p }
        let normalized = list.sessions.map(normalizedSession)
        if append {
            let known = Set(sessions.map(\.id))
            sessions += normalized.filter { !known.contains($0.id) }
            nextCursor = list.nextCursor
        } else if keepLoaded, list.nextCursor != nil, sessions.count > normalized.count {
            let fresh = Set(normalized.map(\.id))
            sessions = normalized + sessions.filter { !fresh.contains($0.id) }
        } else {
            sessions = normalized; nextCursor = list.nextCursor
        }
        total = list.total ?? sessions.count
        if let c = list.counts, !append { counts = c }
        for s in normalized where details[s.id] != nil { mergeSummary(s, full: false) }
        publish()
    }

    func mergeSummary(_ s: DevSession, full: Bool) {
        summaryRequests[s.id] = nil
        guard var d = details[s.id] else { return }
        let isFresh = full || s.updatedAt >= d.updatedAt
        if isFresh {
            if !s.title.isEmpty { d.title = s.title }
            if full || s.branch != nil { d.branch = s.branch }
            if !s.model.isEmpty { d.model = s.model }
            if !s.participants.isEmpty { d.participants = s.participants }
            if full || s.parentId != nil { d.parentId = s.parentId }
            if full || s.worktree != nil { d.worktree = s.worktree }
            if full || s.pr != nil { d.pr = s.pr }
            if full || s.copyOf != nil { d.copyOf = s.copyOf }
            if full || s.remoteUrl != nil { d.remoteUrl = s.remoteUrl }
            d.deletable = s.deletable
            if full || s.approvalMode != nil { d.approvalMode = s.approvalMode }
            if full || s.effort != nil { d.effort = s.effort }
            if full || s.confined != nil { d.confined = s.confined }
            d.status = s.status; d.turnCount = max(d.turnCount, s.turnCount)
            if !s.lastLine.isEmpty { d.lastLine = s.lastLine }
            d.unreadMessages = s.unreadMessages; d.waiting = s.waiting; d.openAsks = s.openAsks; d.latestAsk = s.latestAsk
            if let oa = s.ownerAsks { d.ownerAsks = oa }
            if full || s.projectId != nil { d.projectId = s.projectId }
            d.projectMain = s.projectMain
            if full || s.clearedAt != nil { d.clearedAt = s.clearedAt }
            if full || s.queue != nil || !s.isBusy { d.queue = s.queue }
            d.backgroundTasks = s.backgroundTasks; d.resumable = s.resumable; d.usageLimit = s.usageLimit; d.orchestration = s.orchestration
            if full || s.fanout != nil { d.fanout = s.fanout }
            if full || s.fanoutId != nil { d.fanoutId = s.fanoutId }
            if full || s.issueRef != nil { d.issueRef = s.issueRef }
            d.statusNote = s.isRunning ? (s.statusNote ?? d.statusNote) : nil
            if let p = s.plugins { d.plugins = p }
            if full || s.lastTurnStatus != nil { d.lastTurnStatus = s.lastTurnStatus }
            if s.updatedAt > d.updatedAt { d.updatedAt = s.updatedAt }
            if let c = s.collab { d.collab = c }
        }
        details[s.id] = d
        reapplyLocalAskExpiry(s.id)
        if !s.isBusy && isFresh { reconcileTerminalStatus(s.id, status: s.status) }
    }

    func reconcileTerminalStatus(_ id: String, status: String) {
        guard status != "running" && status != "reviewing", details[id]?.collab?.isRunning != true, var turns = details[id]?.turns else { return }
        let finalStatus = status == "error" ? "error" : "done"
        var changed = false
        for i in turns.indices where turns[i].isRunning {
            turns[i].status = finalStatus
            if var tools = turns[i].tools {
                for j in tools.indices where tools[j].status == "running" { tools[j].status = finalStatus }
                turns[i].tools = tools
            }
            changed = true
        }
        if changed { details[id]?.turns = turns }
    }

    @discardableResult
    func refreshSummary(_ id: String) async -> Int? {
        guard let client = client() else { return nil }
        let connGen = connectionGen, request = UUID()
        summaryRequests[id] = request
        defer { if summaryRequests[id] == request { summaryRequests[id] = nil } }
        guard let d: DevSessionDetail = try? await client.view("devstudio", query: ["session": id, "limit": "1"]),
              !Task.isCancelled, connGen == connectionGen, summaryRequests[id] == request, let s = d.session else { return nil }
        mergeSummary(s, full: true)
        if let i = sessions.firstIndex(where: { $0.id == id }) {
            var row = sessions[i]
            row.status = s.status; row.waiting = s.waiting; row.openAsks = s.openAsks; row.latestAsk = s.latestAsk
            row.projectId = s.projectId; row.projectMain = s.projectMain; row.backgroundTasks = s.backgroundTasks
            row.resumable = s.resumable; row.usageLimit = s.usageLimit; row.orchestration = s.orchestration
            row.statusNote = s.isRunning ? s.statusNote : nil
            if let c = s.collab { row.collab = c }
            if s.updatedAt > row.updatedAt { row.updatedAt = s.updatedAt }
            if !s.lastLine.isEmpty { row.lastLine = s.lastLine }
            sessions[i] = row
            publish()
        }
        return s.streamSeq
    }

    func publish() {
        onSessionsChanged?(sessions)
        let top = sessions.sorted { ($0.isActivelyBusy() ? 1 : 0, $0.updatedAt) > ($1.isActivelyBusy() ? 1 : 0, $1.updatedAt) }.prefix(6)
        SharedSnapshot.update { s in
            s.dev = top.map { .init(id: $0.id, title: $0.title, vendor: $0.vendor.rawValue, status: $0.status, repo: $0.repoName, host: $0.host, lastLine: $0.lastLine, updatedAt: $0.updatedAt) }
        }
    }

    // MARK: - Streams & Lifecycle

    private static func seconds(of d: Duration) -> Double {
        Double(d.components.seconds) + Double(d.components.attoseconds) / 1e18
    }
    private static func jitteredDelay(_ d: Duration) -> Duration {
        let s = seconds(of: d); return s > 0 ? .seconds(s * Double.random(in: 0.8...1.2)) : d
    }
    private static func doubledDelay(_ d: Duration, cap: Duration) -> Duration {
        .seconds(min(seconds(of: d) * 2, seconds(of: cap)))
    }

    private func startListStream() {
        listStream?.cancel()
        let taskId = UUID(); listStreamId = taskId
        listStream = Task { [weak self] in await self?.runListStream(id: taskId) }
    }

    func stopListStream() {
        listStreamId = nil; listStream?.cancel(); listStream = nil
        usageRefreshTask?.cancel(); usageRefreshTask = nil
    }

    var isListStreamRunning: Bool { listStream != nil }
    var isUsageRefreshRunning: Bool { usageRefreshTask != nil }
    func notifyLiveActivity() { onSessionsChanged?(sessions) }

    public func disconnect(purgeDiskCaches: Bool = false) {
        let toPurge = purgeDiskCaches ? [effectiveDiskCacheURL, effectiveOrgCacheURL, effectiveAnnotationsURL].compactMap { $0 } : []
        stopListStream()
        for id in Array(sessionStreams.keys) { stopFollowing(id) }
        connectionGen += 1; reloadGen += 1; listRequestGen += 1; attentionGen += 1
        asksGen += 1; reconnectGen += 1; fanoutsGen += 1; orgVersion += 1
        openLoadGen = [:]; fanoutCompareGen = [:]; issuesLoadGen = [:]; diffLoadGen = [:]; prLoadGen = [:]
        summaryRequests = [:]; orgSerialTask = nil; orgSaving = 0; resyncingSessionIds = []; lastSessionResyncAt = [:]
        hosts = []; models = []; repos = []; projects = []; sessions = []; nextCursor = nil; total = 0; counts = [:]
        loading = false; loadedOnce = false; listFiltered = false; error = nil; openFailed = [:]; lastAskError = nil
        details = [:]; prs = [:]; diffs = [:]; preview = nil; diffAnnotations = [:]; fanouts = []
        fanoutCompares = [:]; fanoutCompareErrors = [:]; issuesByKey = [:]; issuesErrors = [:]
        org = DevOrg(); attention = nil; openAsks = []; sessionAsks = [:]
        asksLoadedFromServer = false; asksLoadedAllHosts = false; asksLoadedHosts = []
        askLiveTouched = [:]; locallyExpiredAskIds = []; loadingMore = false; loadingEarlierIds = []
        shownQuery = nil; openedOrder = []; lastEventIds = [:]; pendingInjections = [:]
        composerDraftText = [:]; composerDraftFiles = [:]; composerDraftSelection = [:]; askDrafts = [:]
        draftTextOrder = []; draftFilesOrder = []; draftSelectionOrder = []; askDraftOrder = []
        detailsOrder = []; diffsOrder = []; prsOrder = []; issuesOrder = []; fanoutComparesOrder = []
        answeringAskIds = []; pingingHosts = false; lastPingAt = .distantPast
        resumeActiveWaiters()
        resetUsageChipsState()
        if purgeDiskCaches {
            for u in toPurge { try? FileManager.default.removeItem(at: u) }
            if usesScopedListCache { DevWorkspaceLayoutStore.shared.clearCurrentScope() }
        }
    }

    private func resumeActiveWaiters() {
        let waiters = Array(activeWaiters.values); activeWaiters.removeAll()
        for w in waiters { w.resume() }
    }

    private func waitUntilAppActive() async {
        while !isAppActive && !Task.isCancelled {
            let waiterId = UUID()
            await withTaskCancellationHandler {
                await withCheckedContinuation { (cont: CheckedContinuation<Void, Never>) in
                    if isAppActive || Task.isCancelled { cont.resume() } else { activeWaiters[waiterId] = cont }
                }
            } onCancel: {
                Task { @MainActor [weak self] in self?.activeWaiters.removeValue(forKey: waiterId)?.resume() }
            }
        }
    }

    /// Shared SSE error classifier: returns `true` to continue the stream loop, `false` to exit.
    private func handleStreamFailure(_ error: Error, delay: inout Duration, maxDelay: Duration, connGen: Int? = nil, onRetry: () -> Void = {}) async -> Bool {
        if error is CancellationError || (error as? APIError) == .unauthorized || Task.isCancelled { return false }
        if let connGen, connGen != connectionGen { return false }
        if case APIError.locked(let retryAfter) = error {
            onRetry()
            try? await Task.sleep(for: .seconds(Double(max(1, retryAfter))))
            return !Task.isCancelled && (connGen == nil || connGen == connectionGen)
        }
        if case APIError.rateLimited = error {
            onRetry()
            delay = max(Self.doubledDelay(delay, cap: .seconds(60)), .seconds(5))
            try? await Task.sleep(for: Self.jitteredDelay(delay))
            return !Task.isCancelled && (connGen == nil || connGen == connectionGen)
        }
        onRetry()
        try? await Task.sleep(for: Self.jitteredDelay(delay))
        delay = Self.doubledDelay(delay, cap: maxDelay)
        return !Task.isCancelled && (connGen == nil || connGen == connectionGen)
    }

    private func runListStream(id taskId: UUID) async {
        defer { if listStreamId == taskId { listStream = nil; listStreamId = nil } }
        var reconnected = false, baseDelay = listRetryDelay, delay = baseDelay
        let maxDelay = max(baseDelay, .seconds(30))
        while !Task.isCancelled {
            if !isAppActive { await waitUntilAppActive(); if Task.isCancelled { return } }
            guard let client = client() else { return }
            if reconnected {
                await reloadQuietly(); await loadAttention(host: hostFilter); await loadOpenAsks(host: hostFilter)
            }
            do {
                for try await m in SSE.stream(client.request(client.url("dev/stream")), session: client.session, baseURL: client.config.baseURL, announceOpen: true) {
                    if let retryMs = m.retry { baseDelay = .seconds(min(60, max(0.1, Double(retryMs) / 1000.0))) }
                    if m.event == SSE.openEvent { delay = baseDelay; continue }
                    guard let ev = DevStreamEvent.parse(m) else { continue }
                    switch ev {
                    case .session(let s):
                        let wasBusy = sessions.first(where: { $0.id == s.id })?.isActivelyBusy() ?? false
                        upsert(s)
                        if wasBusy && !s.isActivelyBusy() && (s.status == "idle" || s.status == "done" || s.status == "error") { onSessionDone?(s) }
                    case .status(let id, let st):
                        summaryRequests[id] = nil
                        let active = (st == "running" || st == "reviewing")
                        var finished: DevSession?
                        if let i = sessions.firstIndex(where: { $0.id == id }) {
                            let wasBusy = sessions[i].isActivelyBusy()
                            sessions[i].status = st
                            if !active { sessions[i].statusNote = nil }
                            if wasBusy && !active && (st == "idle" || st == "done" || st == "error") { finished = sessions[i] }
                            publish()
                        }
                        details[id]?.status = st
                        reconcileTerminalStatus(id, status: st)
                        if !active { details[id]?.statusNote = nil }
                        if let finished { onSessionDone?(finished) }
                    case .collab(let id, let c):
                        summaryRequests[id] = nil
                        mutateSession(id, publishRow: true) { $0.collab = c }
                    case .queue(let id, let q): setQueue(id, q)
                    case .rateLimit(let r): applyLiveRateLimit(r)
                    default: break
                    }
                }
            } catch APIError.notFound {
                if !isAppActive { await waitUntilAppActive(); if Task.isCancelled { return } }
                try? await Task.sleep(for: v1PollDelay ?? .seconds(running.isEmpty ? 30 : 4))
                guard !Task.isCancelled else { return }
                if isAppActive { await reloadQuietly() }
                continue
            } catch {
                guard await handleStreamFailure(error, delay: &delay, maxDelay: maxDelay, onRetry: { reconnected = true }) else { return }
                continue
            }
            if Task.isCancelled { return }
            reconnected = true
            try? await Task.sleep(for: Self.jitteredDelay(delay))
            delay = Self.doubledDelay(delay, cap: maxDelay)
        }
    }

    func reloadQuietly() async {
        guard !loading, let client = client() else { return }
        listRequestGen += 1
        let gen = listRequestGen, q = listQuery(cursor: nil)
        guard let list: DevStudioList = try? await client.view("devstudio", query: q),
              gen == listRequestGen, q == listQuery(cursor: nil) else { return }
        listFiltered = q["q"] != nil || q["source"] != nil || q["host"] != nil
        apply(list, append: false, keepLoaded: q == shownQuery)
        shownQuery = q; loadedOnce = true
    }

    func matchesActiveFilters(_ s: DevSession) -> Bool {
        if let h = hostFilter, s.host != h { return false }
        if let src = sourceFilter, s.source != src { return false }
        let q = query.trimmed.lowercased()
        guard !q.isEmpty else { return true }
        return [s.title, s.repoName, s.lastLine, s.branch ?? ""].contains { $0.lowercased().contains(q) }
    }

    func upsert(_ s: DevSession) {
        let clean = normalizedSession(s)
        let prev = sessions.first(where: { $0.id == clean.id })
        if let i = sessions.firstIndex(where: { $0.id == clean.id }) { sessions[i] = clean }
        else if matchesActiveFilters(clean) { sessions.insert(clean, at: 0) }
        if clean.projectMain == true, let pid = clean.projectId ?? projectId(of: clean) {
            for j in projects.indices {
                if projects[j].id == pid { projects[j].mainSessionId = clean.id }
                else if projects[j].mainSessionId == clean.id { projects[j].mainSessionId = nil }
            }
        } else if prev?.projectMain == true {
            for j in projects.indices where projects[j].mainSessionId == clean.id { projects[j].mainSessionId = nil }
        }
        if let latest = clean.latestAsk, latest.isPending {
            if !locallyExpiredAskIds.contains(latest.id) {
                let e = enrichAsk(latest, sid: clean.id, host: clean.host, title: clean.title, isParent: true)
                upsertOpenAsk(e, live: false)
                if e.parentSessionId == clean.id && e.sessionId != clean.id { upsertSessionAsk(e, for: clean.id) }
            }
        } else if clean.openAskCount == 0 {
            openAsks.removeAll { a in
                a.sessionId == clean.id || (a.parentSessionId == clean.id && (a.sessionId.flatMap { cid in sessions.first(where: { $0.id == cid })?.openAskCount } ?? 0) == 0)
            }
        }
        if (clean.openAsks != prev?.openAsks || clean.latestAsk?.id != prev?.latestAsk?.id), client() != nil {
            Task { [weak self] in await self?.loadOpenAsks(host: self?.hostFilter) }
        }
        if details[clean.id] != nil { mergeSummary(clean, full: false) }
        publish()
    }

    // MARK: - Owner Ask Cache Helpers

    private func markAskLive(_ askId: String) { askLiveSeq += 1; askLiveTouched[askId] = askLiveSeq }

    private func upsertOpenAsk(_ ask: DevOwnerAsk, live: Bool = true) {
        if live { markAskLive(ask.id) }
        if ask.isPending {
            if locallyExpiredAskIds.remove(ask.id) != nil { setCachedAskState([ask.id], from: "expired", to: "pending") }
            if let idx = openAsks.firstIndex(where: { $0.id == ask.id }) { openAsks[idx] = Self.preferRicherAsk(openAsks[idx], ask) }
            else { openAsks.insert(ask, at: 0) }
        } else {
            locallyExpiredAskIds.remove(ask.id)
            openAsks.removeAll { $0.id == ask.id }
        }
    }

    private func upsertSessionAsk(_ ask: DevOwnerAsk, for sessionId: String) {
        var list = sessionAsks[sessionId] ?? []
        if let idx = list.firstIndex(where: { $0.id == ask.id }) { list[idx] = Self.preferRicherAsk(list[idx], ask) }
        else { list.append(ask) }
        sessionAsks[sessionId] = list
    }

    /// Mutates matching `DevOwnerAsk` entries in `details` (optionally scoped to one session) and returns touched session ids.
    @discardableResult
    private func mutateDetailAsks(in onlySid: String? = nil, _ transform: (inout DevOwnerAsk) -> Bool) -> Set<String> {
        var touched = Set<String>()
        for sid in (onlySid.map { [$0] } ?? Array(details.keys)) {
            guard var d = details[sid] else { continue }
            var changed = false
            if var oa = d.ownerAsks {
                for j in oa.indices where transform(&oa[j]) { changed = true }
                if changed { d.ownerAsks = oa }
            }
            if var turns = d.turns {
                var turnsChanged = false
                for ti in turns.indices {
                    guard var oa = turns[ti].ownerAsks else { continue }
                    var tc = false
                    for j in oa.indices where transform(&oa[j]) { tc = true }
                    if tc { turns[ti].ownerAsks = oa; turnsChanged = true }
                }
                if turnsChanged { d.turns = turns; changed = true }
            }
            if changed { details[sid] = d; touched.insert(sid) }
        }
        return touched
    }

    private func reapplyLocalAskExpiry(_ sid: String) {
        guard !locallyExpiredAskIds.isEmpty, details[sid] != nil else { return }
        mutateDetailAsks(in: sid) { a in
            guard a.isPending && locallyExpiredAskIds.contains(a.id) else { return false }
            a.state = "expired"; return true
        }
        if let la = details[sid]?.latestAsk, locallyExpiredAskIds.contains(la.id) { details[sid]?.latestAsk = nil }
        if let w = details[sid]?.waiting, w.isOwnerAsk, locallyExpiredAskIds.contains(w.id) { details[sid]?.waiting = nil }
    }

    private func setCachedAskState(_ ids: Set<String>, from: String, to: String) {
        guard !ids.isEmpty else { return }
        for (sid, list) in sessionAsks where list.contains(where: { ids.contains($0.id) && $0.state == from }) {
            sessionAsks[sid] = list.map { var a = $0; if ids.contains(a.id) && a.state == from { a.state = to }; return a }
        }
        mutateDetailAsks { a in
            guard ids.contains(a.id) && a.state == from else { return false }
            a.state = to; return true
        }
    }

    private func settleAskOnSessions(_ ids: Set<String>, askId: String) {
        for sid in ids {
            clearWaiting(sid, askId)
            mutateSession(sid) { s in
                if s.latestAsk?.id == askId { s.latestAsk = nil }
                if let n = s.openAsks, n > 0 { s.openAsks = n > 1 ? n - 1 : nil }
            }
        }
        if !ids.isEmpty { publish() }
    }

    // MARK: - Detail & Session Streams

    public func open(_ id: String) async {
        guard let id = DevListSelectionGuard.validSessionId(id), let client = client() else { return }
        let connGen = connectionGen, gen = nextRequestSeq()
        openLoadGen[id] = gen
        touchOpened(id); trimLive(keeping: id)
        Task { await warm(id) }
        if sessionStreams[id] != nil, details[id]?.turns != nil { await refreshSummary(id); return }
        openFailed[id] = nil
        do {
            let d: DevSessionDetail = try await client.view("devstudio", query: ["session": id, "limit": "30"])
            guard connGen == connectionGen, openLoadGen[id] == gen else { return }
            if var s = d.session {
                if s.autoOrchestrate == nil, let ao = d.autoOrchestrate { s.autoOrchestrate = ao }
                if s.recommendedTeam == nil, let team = d.recommendedTeam { s.recommendedTeam = team }
                applyDetailSnapshot(id, s, keepPages: true)
                if let i = sessions.firstIndex(where: { $0.id == id }) {
                    if let ao = s.autoOrchestrate { sessions[i].autoOrchestrate = ao }
                    if let team = s.recommendedTeam { sessions[i].recommendedTeam = team }
                }
                lastEventIds[id] = s.streamSeq.map(String.init)
                openFailed[id] = nil
            } else if details[id]?.turns == nil {
                openFailed[id] = "세션을 찾지 못했어요. 끝났거나 다른 맥에서 지워졌을 수 있어요."; return
            }
            if let m = d.models, !m.isEmpty { models = m }
        } catch {
            if Self.isCancellation(error) { return }
            guard connGen == connectionGen, openLoadGen[id] == gen else { return }
            self.error = error.localizedDescription
            if details[id]?.turns == nil { openFailed[id] = "세션을 불러오지 못했어요. 연결을 확인하고 다시 시도해 주세요." }
            return
        }
        guard !Task.isCancelled, connGen == connectionGen, openLoadGen[id] == gen, openedOrder.contains(id) else { return }
        follow(id)
    }

    public func fullTool(_ session: String, _ toolId: String, subagent: String? = nil) async -> DevTool? {
        guard let client = client() else { return nil }
        var q = ["session": session, "tool": toolId]
        if let subagent { q["subagent"] = subagent }
        struct R: Decodable { var tool: DevTool? }
        return (try? await client.view("devstudio", query: q, as: R.self))?.tool
    }

    public func subagent(_ session: String, _ sub: String) async -> DevSession? {
        guard let client = client() else { return nil }
        let d: DevSessionDetail? = try? await client.view("devstudio", query: ["session": session, "subagent": sub, "limit": "200"])
        return d?.session
    }

    public func loadEarlier(_ id: String) async {
        guard !loadingEarlierIds.contains(id), let client = client(), let cur = details[id], cur.hasMore == true, let first = cur.firstIndex else { return }
        loadingEarlierIds.insert(id); defer { loadingEarlierIds.remove(id) }
        guard let d: DevSessionDetail = try? await client.view("devstudio", query: ["session": id, "before": "\(first)", "limit": "40"]), let s = d.session else { return }
        let latest = details[id]?.turns ?? []
        let existingIds = Set(latest.map(\.id))
        details[id]?.turns = (s.turns ?? []).filter { !existingIds.contains($0.id) } + latest
        details[id]?.firstIndex = s.firstIndex; details[id]?.hasMore = s.hasMore
    }

    public func close(_ id: String) { trimLive(keeping: nil) }

    func trimLive(keeping current: String?) {
        while openedOrder.count > Self.keepLive {
            guard let old = openedOrder.first(where: { $0 != current }) else { return }
            openedOrder.removeAll { $0 == old }; stopFollowing(old); lastEventIds[old] = nil
        }
    }

    func stopFollowing(_ id: String) {
        summaryRequests[id] = nil; sessionStreamIds[id] = nil
        sessionStreams[id]?.cancel(); sessionStreams[id] = nil
    }

    var followedSessionIds: Set<String> { Set(sessionStreams.keys) }
    func touchOpened(_ id: String) { openedOrder.removeAll { $0 == id }; openedOrder.append(id) }

    func follow(_ id: String, reconnecting: Bool = false) {
        guard sessionStreams[id] == nil else { return }
        if !openedOrder.contains(id) { touchOpened(id); trimLive(keeping: id) }
        let taskId = UUID(); sessionStreamIds[id] = taskId
        sessionStreams[id] = Task { [weak self] in await self?.runSessionStream(id, taskId: taskId, reconnecting: reconnecting) }
    }

    func resolvedLastEventId(for id: String) -> String? {
        switch (lastEventIds[id], details[id]?.streamSeq) {
        case let (c?, s?): (Int(c).map { $0 >= s } ?? true) ? c : String(s)
        case let (c?, nil): c
        case let (nil, s?): String(s)
        case (nil, nil): nil
        }
    }

    func recordSequenceReset(for id: String, to seq: Int) -> String {
        let resetId = String(seq); lastEventIds[id] = resetId; details[id]?.streamSeq = seq; return resetId
    }

    private func runSessionStream(_ id: String, taskId: UUID, reconnecting: Bool = false) async {
        defer { if sessionStreamIds[id] == taskId { sessionStreams[id] = nil; sessionStreamIds[id] = nil } }
        let connGen = connectionGen
        var lastId = resolvedLastEventId(for: id), reconnect = reconnecting, baseDelay = sessionRetryDelay, delay = baseDelay
        let maxDelay = max(baseDelay, .seconds(30))
        while !Task.isCancelled && connGen == connectionGen {
            if !isAppActive { await waitUntilAppActive(); if Task.isCancelled || connGen != connectionGen { return } }
            guard let client = client() else { return }
            if reconnect {
                let prevTurnCount = max(details[id]?.turnCount ?? 0, details[id]?.turns?.count ?? 0)
                let prevSeq = lastId.flatMap(Int.init)
                let latestSeq = await refreshSummary(id)
                guard !Task.isCancelled, connGen == connectionGen else { return }
                let seqReset = latestSeq != nil && prevSeq != nil && latestSeq! < prevSeq!
                let largeGap = latestSeq != nil && prevSeq != nil && (latestSeq! - prevSeq!) > 50
                if seqReset || largeGap || (details[id]?.turnCount ?? prevTurnCount) > prevTurnCount {
                    if let latestSeq, seqReset { lastId = recordSequenceReset(for: id, to: latestSeq) }
                    if let fresh: DevSessionDetail = try? await client.view("devstudio", query: ["session": id, "limit": "30"]), let s = fresh.session {
                        guard !Task.isCancelled, connGen == connectionGen, details[id] != nil else { return }
                        applyDetailSnapshot(id, s, keepPages: true)
                        if let seq = s.streamSeq { lastId = recordSequenceReset(for: id, to: seq) }
                    }
                }
            }
            reconnect = true
            var r = client.request(client.url("dev/stream", query: ["session": id]))
            if let lastId { r.setValue(lastId, forHTTPHeaderField: "Last-Event-ID") }
            do {
                for try await m in SSE.stream(r, session: client.session, baseURL: client.config.baseURL, announceOpen: true) {
                    guard !Task.isCancelled, connGen == connectionGen else { return }
                    if let retryMs = m.retry { baseDelay = .seconds(min(60, max(0.1, Double(retryMs) / 1000.0))) }
                    if m.event == SSE.openEvent { delay = baseDelay; continue }
                    if let eid = m.id { lastId = eid; lastEventIds[id] = eid; if let seq = Int(eid) { details[id]?.streamSeq = seq } }
                    if let ev = DevStreamEvent.parse(m) { apply(ev, to: id) }
                }
            } catch APIError.notFound {
                while !Task.isCancelled && connGen == connectionGen {
                    if !isAppActive { await waitUntilAppActive(); if Task.isCancelled || connGen != connectionGen { break } }
                    try? await Task.sleep(for: .seconds(details[id]?.isBusy == true ? 1.5 : 8))
                    guard !Task.isCancelled, connGen == connectionGen, isAppActive else { continue }
                    if let d: DevSessionDetail = try? await client.view("devstudio", query: ["session": id]), let s = d.session {
                        guard !Task.isCancelled, connGen == connectionGen, details[id] != nil else { break }
                        applyDetailSnapshot(id, s, keepPages: false)
                        lastEventIds[id] = s.streamSeq.map(String.init)
                    }
                }
                return
            } catch {
                guard await handleStreamFailure(error, delay: &delay, maxDelay: maxDelay, connGen: connGen) else { return }
                continue
            }
            if Task.isCancelled || connGen != connectionGen { return }
            try? await Task.sleep(for: Self.jitteredDelay(delay))
            delay = Self.doubledDelay(delay, cap: maxDelay)
        }
    }

    func scheduleSessionTurnResync(_ id: String) {
        guard !resyncingSessionIds.contains(id), let client = client() else { return }
        if let last = lastSessionResyncAt[id], Date.now.timeIntervalSince(last) < 1.0 { return }
        resyncingSessionIds.insert(id); lastSessionResyncAt[id] = .now
        let connGen = connectionGen
        Task { [weak self] in
            defer { self?.resyncingSessionIds.remove(id) }
            guard let fresh: DevSessionDetail = try? await client.view("devstudio", query: ["session": id, "limit": "30"]),
                  let s = fresh.session, let self, connGen == self.connectionGen, self.details[id] != nil else { return }
            self.applyDetailSnapshot(id, s, keepPages: true)
            if let seq = s.streamSeq { _ = self.recordSequenceReset(for: id, to: seq) }
        }
    }

    private func upsertTurnItem<T: Identifiable>(_ id: String, turnId: String, keyPath: WritableKeyPath<DevTurn, [T]?>, item: T) -> Bool where T.ID == String {
        guard let i = details[id]?.turns?.firstIndex(where: { $0.id == turnId }) else { return false }
        var list = details[id]?.turns?[i][keyPath: keyPath] ?? []
        if let j = list.firstIndex(where: { $0.id == item.id }) { list[j] = item } else { list.append(item) }
        details[id]?.turns?[i][keyPath: keyPath] = list
        return true
    }

    func apply(_ ev: DevStreamEvent, to id: String) { applyStreamPatch(ev, to: id) }

    private func applyStreamPatch(_ ev: DevStreamEvent, to id: String) {
        summaryRequests[id] = nil
        switch ev {
        case .status(_, let st):
            let active = (st == "running" || st == "reviewing")
            mutateSession(id, publishRow: true) { $0.status = st; if !active { $0.statusNote = nil } }
            reconcileTerminalStatus(id, status: st)
        case .turn(let t):
            var turns = details[id]?.turns ?? []
            if let i = turns.firstIndex(where: { $0.id == t.id }) {
                turns[i] = t
            } else if t.role == "user",
                      let i = turns.lastIndex(where: { $0.isLocal && $0.role == "user" && Self.sameOwnerText($0.text, t.text) }) {
                var merged = t
                if (merged.images?.isEmpty ?? true) && (merged.attachments?.isEmpty ?? true), let imgs = turns[i].images, !imgs.isEmpty { merged.images = imgs }
                turns[i] = merged
            } else if t.collabRole == "consult",
                      let asking = turns.lastIndex(where: { $0.role == "assistant" && $0.isRunning && $0.collabRole != "consult" }) {
                turns.insert(t, at: asking)
            } else {
                turns.append(t)
            }
            details[id]?.turns = turns
            if let i = sessions.firstIndex(where: { $0.id == id }) {
                if !t.text.trimmed.isEmpty { sessions[i].lastLine = String(t.text.prefix(100)) }
                if t.at > sessions[i].updatedAt { sessions[i].updatedAt = t.at }
            }
        case .delta(let turnId, let text):
            guard let i = details[id]?.turns?.firstIndex(where: { $0.id == turnId }) else { scheduleSessionTurnResync(id); return }
            details[id]?.turns?[i].text += text
        case .tool(let turnId, let tool):
            if !upsertTurnItem(id, turnId: turnId, keyPath: \.tools, item: tool) { scheduleSessionTurnResync(id) }
        case .session(let s): upsert(s)
        case .permission(let turnId, let p):
            guard upsertTurnItem(id, turnId: turnId, keyPath: \.permissions, item: p) else { return }
            if !p.isPending { clearWaiting(id, p.id) }
        case .proposal(let turnId, let p):
            guard upsertTurnItem(id, turnId: turnId, keyPath: \.proposals, item: p) else { return }
            if !p.isPending { clearWaiting(id, p.id) }
        case .ownerAsk(let turnId, let ask):
            let enriched = enrichAsk(ask, sid: id, host: session(id)?.host)
            upsertOpenAsk(enriched)
            var matchedTurn = false
            if let i = details[id]?.turns?.firstIndex(where: { $0.id == turnId }) {
                var list = details[id]?.turns?[i].ownerAsks ?? []
                if let j = list.firstIndex(where: { $0.id == enriched.id }) { list[j] = Self.preferRicherAsk(list[j], enriched) }
                else { list.append(enriched) }
                details[id]?.turns?[i].ownerAsks = list; matchedTurn = true
            } else if !mutateDetailAsks(in: id, { a in
                guard a.id == enriched.id else { return false }; a = Self.preferRicherAsk(a, enriched); return true
            }).isEmpty {
                matchedTurn = true
            }
            if !matchedTurn || sessionAsks[id]?.contains(where: { $0.id == enriched.id }) == true { upsertSessionAsk(enriched, for: id) }
            let relatedIds = Set([id, enriched.sessionId, enriched.parentSessionId].compactMap { $0 })
            for sid in relatedIds where sid != id {
                mutateDetailAsks(in: sid) { a in guard a.id == enriched.id else { return false }; a = Self.preferRicherAsk(a, enriched); return true }
                if sessionAsks[sid]?.contains(where: { $0.id == enriched.id }) == true || (enriched.parentSessionId == sid && enriched.isPending) {
                    upsertSessionAsk(enriched, for: sid)
                }
            }
            if !enriched.isPending {
                settleAskOnSessions(relatedIds, askId: enriched.id)
            } else {
                for sid in relatedIds {
                    mutateSession(sid) { s in s.latestAsk = enriched; if (s.openAsks ?? 0) == 0 { s.openAsks = 1 } }
                }
                publish()
            }
        case .statusNote(_, let message, let phase, let progress):
            guard details[id]?.isRunning == true || sessions.first(where: { $0.id == id })?.isRunning == true else { return }
            let prefix = [phase, progress.map { "\($0)%" }].compactMap { $0 }.joined(separator: " · ")
            let formatted = prefix.isEmpty ? message : "[\(prefix)] \(message)"
            mutateSession(id) { $0.statusNote = formatted }
        case .queue(_, let q): setQueue(id, q)
        case .collab(_, let c): mutateSession(id) { $0.collab = c }
        case .rateLimit(let reading): applyLiveRateLimit(reading)
        }
    }

    // MARK: - Actions & Projects

    @discardableResult
    func actResult(_ action: String, _ body: [String: JSONValue]) async -> Result<JSONValue, Error> {
        guard let client = client() else { self.error = "서버에 연결되어 있지 않아요."; return .failure(APIError.offline) }
        do { let r: JSONValue = try await client.action("devstudio", action, body); error = nil; return .success(r) }
        catch { self.error = error.localizedDescription; return .failure(error) }
    }

    @discardableResult
    func act(_ action: String, _ body: [String: JSONValue]) async -> JSONValue? {
        if case .success(let r) = await actResult(action, body) { return r }
        return nil
    }

    public func project(_ id: String?) -> DevProject? { id.flatMap { pid in projects.first { $0.id == pid } } }

    public func projectId(of s: DevSession) -> String? {
        if let id = s.projectId, project(id) != nil { return id }
        var cur = s, hops = 0
        while let parent = cur.parentId, let p = sessions.first(where: { $0.id == parent }), hops < 4 {
            if let id = p.projectId, project(id) != nil { return id }
            cur = p; hops += 1
        }
        let path = s.repoPath
        var best: (id: String, len: Int)?
        for p in projects {
            var roots = p.repos + (Self.legacyProjectPaths[p.id] ?? [])
            if let f = p.folder, !f.isEmpty { roots.append(f) }
            for r in roots where (path == r || path.hasPrefix(r.hasSuffix("/") ? r : r + "/")) && r.count > (best?.len ?? 0) {
                best = (p.id, r.count)
            }
        }
        return best?.id
    }

    public func groupKey(of s: DevSession, in byId: [String: DevSession]) -> String {
        let k = org.folderKey(of: s, in: byId)
        if k.hasPrefix("project:") { if project(String(k.dropFirst(8))) != nil { return k } }
        else if org.isCustom(k) { return k }
        if let pid = projectId(of: s) { return "project:" + pid }
        return k.hasPrefix("project:") ? s.repoKey : k
    }

    public func sessions(inProject id: String) -> [DevSession] {
        sessions.filter { projectId(of: $0) == id }.sorted { $0.updatedAt > $1.updatedAt }
    }

    @discardableResult
    public func saveProject(_ p: DevProject, isNew: Bool) async -> DevProject? {
        var dict: [String: JSONValue] = [
            "name": .string(p.name), "host": .string(p.host), "repos": .array(p.repos.map(JSONValue.string)),
            "primaryRepo": .string(p.primaryRepo), "orchestration": .string(p.orchestration), "worktree": .bool(p.worktree),
            "testCommand": .string(p.testCommand ?? ""), "notes": .string(p.notes ?? ""),
            "roles": .object(["coordinator": .string(p.roles.coordinator), "ui": .array(p.roles.ui.map(JSONValue.string)),
                              "backend": .array(p.roles.backend.map(JSONValue.string)), "review": .array(p.roles.review.map(JSONValue.string))]),
        ]
        if !isNew { dict["id"] = .string(p.id) }
        if let a = p.aliases, !a.isEmpty { dict["aliases"] = .array(a.map(JSONValue.string)) }
        if let f = p.folder, !f.isEmpty { dict["folder"] = .string(f) }
        guard let r = await act("projectSave", ["project": .object(dict)]) else { return nil }
        let saved: DevProject? = r["project"]?.decode()
        if let saved {
            if let i = projects.firstIndex(where: { $0.id == saved.id }) { projects[i] = saved } else { projects.append(saved) }
        }
        await reloadQuietly()
        return saved
    }

    public func mainSession(ofProject id: String) -> DevSession? {
        if let sid = project(id)?.mainSessionId, let s = session(sid) { return s }
        return sessions.first { $0.projectMain == true && projectId(of: $0) == id }
    }

    public func isProjectMain(_ s: DevSession) -> Bool {
        s.projectMain == true || projects.contains { $0.mainSessionId == s.id }
    }

    @discardableResult
    public func setProjectMain(_ projectId: String, sessionId: String?) async -> Bool {
        let prevProjects = projects
        let prevSession = Dictionary(uniqueKeysWithValues: sessions.map { ($0.id, ($0.projectMain, $0.projectId)) })
        let prevDetail = Dictionary(uniqueKeysWithValues: details.map { ($0.key, ($0.value.projectMain, $0.value.projectId)) })
        let prevMainId = projects.first(where: { $0.id == projectId })?.mainSessionId
        if let i = projects.firstIndex(where: { $0.id == projectId }) { projects[i].mainSessionId = sessionId }
        if let sessionId {
            for j in projects.indices where projects[j].id != projectId && projects[j].mainSessionId == sessionId { projects[j].mainSessionId = nil }
        }
        if let prevMainId, prevMainId != sessionId { mutateSession(prevMainId) { $0.projectMain = nil } }
        if let sessionId { mutateSession(sessionId) { $0.projectMain = true; $0.projectId = projectId } }
        guard await act("projectSetMain", ["projectId": .string(projectId), "sessionId": sessionId.map(JSONValue.string) ?? .null]) != nil else {
            projects = prevProjects
            for i in sessions.indices { if let p = prevSession[sessions[i].id] { sessions[i].projectMain = p.0; sessions[i].projectId = p.1 } }
            for (k, p) in prevDetail where details[k] != nil { details[k]?.projectMain = p.0; details[k]?.projectId = p.1 }
            return false
        }
        if let sessionId { await move([sessionId], to: "project:" + projectId) }
        await reloadQuietly()
        return true
    }

    @discardableResult
    public func setProject(_ ids: [String], projectId: String?) async -> Bool {
        let connGen = connectionGen
        let prevS = Dictionary(uniqueKeysWithValues: ids.compactMap { sid in sessions.first(where: { $0.id == sid }).map { (sid, $0.projectId) } })
        let prevD = Dictionary(uniqueKeysWithValues: ids.compactMap { sid in details[sid].map { (sid, $0.projectId) } })
        for sid in ids { mutateSession(sid) { $0.projectId = projectId } }
        guard await act("setProject", ["sessionIds": .array(ids.map(JSONValue.string)), "projectId": projectId.map(JSONValue.string) ?? .null]) != nil else {
            if connGen == connectionGen {
                for (sid, p) in prevS { if let i = sessions.firstIndex(where: { $0.id == sid }) { sessions[i].projectId = p } }
                for (sid, p) in prevD where details[sid] != nil { details[sid]?.projectId = p }
            }
            return false
        }
        guard connGen == connectionGen else { return true }
        await move(ids, to: projectId.map { "project:" + $0 })
        await reloadQuietly()
        return true
    }

    public func deleteProject(_ id: String) async -> Bool {
        guard await act("projectDelete", ["id": .string(id)]) != nil else { return false }
        projects.removeAll { $0.id == id }
        return true
    }

    public func create(host: String, repoPath: String, prompt: String, models: [String], images: [String],
                       worktree: Bool, baseRef: String? = nil, branchPrefix: String? = nil, projectId: String? = nil) async -> String? {
        var body: [String: JSONValue] = [
            "host": .string(host), "repoPath": .string(repoPath), "prompt": .string(prompt),
            "models": .array(models.map(JSONValue.string)), "model": .string(models.first ?? "claude:opus"), "worktree": .bool(worktree),
        ]
        if let projectId { body["projectId"] = .string(projectId) }
        if !images.isEmpty { body["images"] = .array(images.map(JSONValue.string)) }
        if let b = baseRef?.trimmingCharacters(in: .whitespaces), !b.isEmpty { body["baseRef"] = .string(b) }
        if let p = branchPrefix?.trimmingCharacters(in: .whitespaces), !p.isEmpty { body["branchPrefix"] = .string(p) }
        guard let r = await act("create", body), let id = r["sessionId"]?.string else { return nil }
        await reloadQuietly()
        return id
    }

    @discardableResult
    public func send(_ id: String, prompt: String, targets: [String], mode: String, images: [String],
                     collab: String? = nil, testCommand: String? = nil, optimisticImages: [DevImageRef]? = nil) async -> Bool {
        let clientId = UUID().uuidString, localId = "local-\(clientId)", connGen = connectionGen
        var body: [String: JSONValue] = ["sessionId": .string(id), "prompt": .string(prompt), "mode": .string(mode), "clientId": .string(clientId)]
        if let collab, targets.count >= 2 {
            var c: [String: JSONValue] = ["kind": .string(collab), "members": .array(targets.map(JSONValue.string))]
            if let t = testCommand, !t.isEmpty { c["testCommand"] = .string(t) }
            body["collab"] = .object(c)
        }
        if !targets.isEmpty { body["targets"] = .array(targets.map(JSONValue.string)); body["model"] = .string(targets[0]) }
        if !images.isEmpty { body["images"] = .array(images.map(JSONValue.string)) }
        sentNonce[id, default: 0] += 1
        let prevStatus = details[id]?.status, prevRowStatus = sessions.first(where: { $0.id == id })?.status
        let busy = details[id]?.isActivelyBusy() == true && collab == nil
        if busy {
            body["queue"] = .bool(true)
            setQueue(id, (details[id]?.queue ?? []) + [DevQueuedMessage(id: localId, text: prompt, images: images.isEmpty ? nil : images, targets: targets.isEmpty ? nil : targets, mode: mode)])
        } else {
            let opt = DevTurn(id: localId, role: "user", text: prompt, status: "done", images: (optimisticImages?.isEmpty == false) ? optimisticImages : nil)
            let withOpt = (details[id]?.turns ?? []) + [opt]
            details[id]?.turns = withOpt
            mutateSession(id) { $0.status = "running" }
        }
        error = nil
        let r = await act("send", body)
        guard connGen == connectionGen else { return false }
        guard let r else {
            if busy {
                setQueue(id, (details[id]?.queue ?? []).filter { $0.id != localId })
            } else {
                let withoutLocal = (details[id]?.turns ?? []).filter { $0.id != localId }
                details[id]?.turns = withoutLocal; details[id]?.status = prevStatus ?? "idle"
                if let i = sessions.firstIndex(where: { $0.id == id }), let prevRowStatus { sessions[i].status = prevRowStatus }
            }
            return false
        }
        if let s: DevSession = r["session"]?.decode() {
            details[id] = mergedAfterSend(old: details[id], server: s, localId: localId)
            touchDetailCache(id); reapplyLocalAskExpiry(id)
            if let i = sessions.firstIndex(where: { $0.id == id }) { sessions[i].status = s.status }
        }
        if r["queued"] != nil || r["queue"] != nil {
            let withoutLocal = (details[id]?.turns ?? []).filter { $0.id != localId }
            details[id]?.turns = withoutLocal
            if let q = Self.decodeQueue(r["queue"]) { setQueue(id, q) }
        }
        follow(id)
        return true
    }

    func mergedAfterSend(old: DevSession?, server: DevSession, localId: String) -> DevSession {
        guard let old, let oldTurns = old.turns else { return server }
        guard let page = server.turns else {
            var m = server; m.turns = oldTurns; m.firstIndex = old.firstIndex; m.hasMore = old.hasMore; return m
        }
        var merged = server
        let pageIds = Set(page.map(\.id))
        let earlier = oldTurns.prefix { !pageIds.contains($0.id) }.filter { !$0.isLocal }
        let earlierIds = Set(earlier.map(\.id))
        var turns = Array(earlier) + page + oldTurns.filter { !pageIds.contains($0.id) && !$0.isLocal && !earlierIds.contains($0.id) }
        if let local = oldTurns.first(where: { $0.id == localId }) {
            if let idx = turns.lastIndex(where: { $0.role == "user" && Self.sameOwnerText($0.text, local.text) }) {
                if (turns[idx].images?.isEmpty ?? true) && (turns[idx].attachments?.isEmpty ?? true), let imgs = local.images, !imgs.isEmpty {
                    turns[idx].images = imgs
                }
            } else {
                turns.append(local)
            }
        }
        merged.turns = turns
        if !earlier.isEmpty { merged.firstIndex = old.firstIndex; merged.hasMore = old.hasMore }
        return merged
    }

    static func keepingEarlierPages(old: DevSession?, page: DevSession) -> DevSession {
        guard let old, let oldTurns = old.turns, !oldTurns.isEmpty else { return page }
        guard let pageTurns = page.turns else {
            var m = page; m.turns = oldTurns; m.firstIndex = old.firstIndex; m.hasMore = old.hasMore; return m
        }
        guard let firstId = pageTurns.first?.id, let cut = oldTurns.firstIndex(where: { $0.id == firstId }), cut > 0 else { return page }
        var m = page; m.turns = oldTurns[..<cut].filter { !$0.isLocal } + pageTurns; m.firstIndex = old.firstIndex; m.hasMore = old.hasMore
        return m
    }

    static func sameOwnerText(_ a: String, _ b: String) -> Bool { a.trimmed == b.trimmed }
    static func decodeQueue(_ v: JSONValue?) -> [DevQueuedMessage]? { v?.decode() }

    func setQueue(_ id: String, _ q: [DevQueuedMessage]) {
        summaryRequests[id] = nil
        let value: [DevQueuedMessage]? = q.isEmpty ? nil : q
        mutateSession(id) { $0.queue = value }
    }

    public func queue(_ id: String, item: DevQueuedMessage, op: String, text: String? = nil) async {
        let before = session(id)?.queue ?? []
        switch op {
        case "delete": setQueue(id, before.filter { $0.id != item.id })
        case "edit": setQueue(id, before.map { var x = $0; if x.id == item.id, let text { x.text = text }; return x })
        case "now": setQueue(id, [item] + before.filter { $0.id != item.id })
        default: break
        }
        var body: [String: JSONValue] = ["sessionId": .string(id), "id": .string(item.id), "op": .string(op)]
        if op == "edit", let text { body["text"] = .string(text) }
        guard let r = await act("queue", body) else { setQueue(id, before); return }
        if let q = Self.decodeQueue(r["queue"]) { setQueue(id, q) }
        if op == "now" { follow(id) }
    }

    public func setApprovalMode(_ id: String, ask: Bool) async { await setMode(id, ask ? "ask" : "auto") }

    @discardableResult
    public func setMode(_ id: String, _ mode: String) async -> Bool {
        let old = session(id)?.approvalMode
        setApprovalModeLocally(id, mode)
        guard let r = await act("approvalMode", ["sessionId": .string(id), "mode": .string(mode)]) else {
            setApprovalModeLocally(id, old); return false
        }
        if let m = r["approvalMode"]?.string { setApprovalModeLocally(id, m) }
        return true
    }

    public func setEffort(_ id: String, _ effort: String?) async {
        let old = session(id)?.effort
        setEffortLocally(id, effort)
        guard let r = await act("effort", ["sessionId": .string(id), "effort": .string(effort ?? "")]) else {
            setEffortLocally(id, old); return
        }
        setEffortLocally(id, r["effort"]?.string)
    }

    func setEffortLocally(_ id: String, _ effort: String?) { mutateSession(id) { $0.effort = effort } }
    func setApprovalModeLocally(_ id: String, _ mode: String?) { mutateSession(id) { $0.approvalMode = mode } }
    func setAutoOrchestrateLocally(_ id: String, _ enabled: Bool?) { mutateSession(id) { $0.autoOrchestrate = enabled } }
    func setRecommendedTeamLocally(_ id: String, _ team: DevOrchestrationTeam?) { mutateSession(id) { $0.recommendedTeam = team } }

    public func setAutoOrchestrate(sessionId: String, enabled: Bool) async {
        let old = session(sessionId)?.autoOrchestrate
        setAutoOrchestrateLocally(sessionId, enabled)
        guard let client = client() else { setAutoOrchestrateLocally(sessionId, old); return }
        do {
            let r: JSONValue = try await client.action("devstudio", "setAutoOrchestrate", ["sessionId": .string(sessionId), "enabled": .bool(enabled)])
            if let v = r["autoOrchestrate"]?.bool ?? r["enabled"]?.bool { setAutoOrchestrateLocally(sessionId, v) }
            if let team: DevOrchestrationTeam = r["recommendedTeam"]?.decode() { setRecommendedTeamLocally(sessionId, team) }
        } catch {
            self.error = error.localizedDescription; setAutoOrchestrateLocally(sessionId, old)
        }
    }

    public func clearContext(_ id: String) async {
        guard let t: DevTurn = await performDevAction("clearContext", ["sessionId": .string(id)], key: "turn") else { return }
        mutateSession(id) { $0.clearedAt = t.at }
        guard details[id] != nil, details[id]?.turns?.contains(where: { $0.id == t.id }) != true else { return }
        let next = (details[id]?.turns ?? []) + [t]
        details[id]?.turns = next
    }

    public func warm(_ id: String) async {
        guard let client = client() else { return }
        let _: JSONValue? = try? await client.action("devstudio", "warm", ["sessionId": .string(id)])
    }

    public func files(_ id: String, matching q: String) async -> [String] {
        guard let client = client(),
              let r: JSONValue = try? await client.action("devstudio", "files", ["sessionId": .string(id), "q": .string(q)]) else { return [] }
        return r["files"]?.array.compactMap(\.string) ?? []
    }

    public func instructions(_ id: String) async throws -> DevInstructions {
        guard let client = client() else { throw APIError.unauthorized }
        struct R: Decodable { var instructions: DevInstructions }
        return try await client.action("devstudio", "instructions", ["sessionId": .string(id)], as: R.self).instructions
    }

    func clearWaiting(_ id: String, _ cardId: String) {
        var changed = false
        if let k = sessions.firstIndex(where: { $0.id == id }), sessions[k].waiting?.id == cardId { sessions[k].waiting = nil; changed = true }
        if details[id]?.waiting?.id == cardId { details[id]?.waiting = nil }
        if changed { publish() }
    }

    private func restoreWaiting(_ id: String, _ prev: DevWaiting?) {
        guard let prev else { return }
        var changed = false
        if let k = sessions.firstIndex(where: { $0.id == id }), sessions[k].waiting == nil { sessions[k].waiting = prev; changed = true }
        if details[id] != nil, details[id]?.waiting == nil { details[id]?.waiting = prev }
        if changed { publish() }
    }

    public func answer(_ id: String, permission p: DevPermission, decision: String) async {
        let connGen = connectionGen, prevWaiting = session(id)?.waiting, shown = decision == "deny" ? "denied" : "allowed"
        setPermission(id, p.id, from: "pending", to: shown, forSession: decision == "allow_session")
        clearWaiting(id, p.id)
        if case .failure(let err) = await actResult("permission", ["sessionId": .string(id), "permissionId": .string(p.id), "decision": .string(decision)]) {
            guard connGen == connectionGen else { return }
            if let api = err as? APIError, api == .gone || api == .notFound {
                setPermission(id, p.id, from: shown, to: "expired", forSession: false); error = nil
            } else {
                setPermission(id, p.id, from: shown, to: "pending", forSession: false)
                if prevWaiting?.id == p.id { restoreWaiting(id, prevWaiting) }
            }
        }
    }

    @discardableResult
    public func answer(_ id: String, proposal p: DevProposal, create: Bool, title: String? = nil, model: String? = nil) async -> String? {
        let t = title?.nonEmptyTrimmed
        return await answer(id, proposalId: p.id, create: create, title: t == p.title ? nil : t, model: model == p.model ? nil : model)
    }

    @discardableResult
    public func answer(_ id: String, proposalId: String, create: Bool, title: String? = nil, model: String? = nil) async -> String? {
        let connGen = connectionGen, prevWaiting = session(id)?.waiting
        var body: [String: JSONValue] = ["sessionId": .string(id), "proposalId": .string(proposalId), "decision": .string(create ? "create" : "decline")]
        if create, let title { body["title"] = .string(title) }
        if create, let model { body["model"] = .string(model) }
        clearWaiting(id, proposalId)
        switch await actResult("subsession", body) {
        case .failure(let err):
            guard connGen == connectionGen else { return nil }
            if let api = err as? APIError, api == .gone || api == .notFound { setProposal(id, proposalId, state: "expired", childId: nil); error = nil }
            else if prevWaiting?.id == proposalId { restoreWaiting(id, prevWaiting) }
            return nil
        case .success(let r):
            let childId = r["sessionId"]?.string
            guard connGen == connectionGen else { return childId }
            setProposal(id, proposalId, state: create ? "created" : "declined", childId: childId)
            if childId != nil { await reloadQuietly() }
            return childId
        }
    }

    func setProposal(_ id: String, _ pid: String, state: String, childId: String?) {
        guard let turns = details[id]?.turns, let i = turns.firstIndex(where: { $0.proposals?.contains { $0.id == pid } == true }),
              let j = turns[i].proposals?.firstIndex(where: { $0.id == pid }), turns[i].proposals![j].isPending else { return }
        details[id]?.turns?[i].proposals?[j].state = state
        if let childId { details[id]?.turns?[i].proposals?[j].childId = childId }
    }

    func setPermission(_ id: String, _ pid: String, from: String, to state: String, forSession: Bool) {
        guard let turns = details[id]?.turns, let i = turns.firstIndex(where: { $0.permissions?.contains { $0.id == pid } == true }),
              let j = turns[i].permissions?.firstIndex(where: { $0.id == pid }) else { return }
        var p = turns[i].permissions![j]
        guard p.state == from else { return }
        p.state = state; p.forSession = forSession ? true : nil
        details[id]?.turns?[i].permissions?[j] = p
    }

    public func stop(_ id: String) async {
        guard await act("stop", ["sessionId": .string(id)]) != nil else { return }
        mutateSession(id, publishRow: true) { $0.status = "idle"; $0.statusNote = nil }
        reconcileTerminalStatus(id, status: "idle")
    }

    @discardableResult
    public func resume(_ id: String) async -> Bool {
        guard let r = await act("resume", ["sessionId": .string(id)]) else { return false }
        if let s: DevSession = r["session"]?.decode() {
            details[id] = s; reapplyLocalAskExpiry(id); upsert(s)
        } else {
            mutateSession(id) { $0.resumable = false; $0.status = "running" }
        }
        follow(id)
        Task { await loadAttention() }
        return true
    }

    public func continueWithFallback(_ id: String, model: String) async {
        await send(id, prompt: "한도 대기를 해제하고 \(model) 모델로 이어서 진행해 주세요.", targets: [model], mode: "each", images: [])
        Task { await loadAttention() }
    }

    // MARK: - Attention & Worktrees

    public func loadAttention(host: String? = nil) async {
        guard let client = client() else { return }
        attentionGen += 1; let gen = attentionGen
        var q = ["attention": "1"]
        if let host, !host.isEmpty { q["host"] = host }
        if let snap: DevAttentionSnapshot = try? await client.view("devstudio", query: q), gen == attentionGen { attention = snap }
    }

    private func optimisticAttention(_ op: String, body: [String: JSONValue], mutate: () -> Void) async {
        let connGen = connectionGen, prev = attention
        mutate()
        var req = body; req["op"] = .string(op)
        guard await act("attention", req) != nil else { if connGen == connectionGen { attention = prev }; return }
        guard connGen == connectionGen else { return }
        await loadAttention(host: hostFilter)
    }

    public func snoozeAttention(_ item: DevAttentionItem, minutes: Int) async {
        await optimisticAttention("snooze", body: ["id": .string(item.id), "minutes": .number(Double(minutes)), "itemAt": .string(item.itemAtString)]) {
            applyLocalAttentionChange(id: item.id, snoozedUntil: Date.now.addingTimeInterval(Double(minutes) * 60), dismiss: false)
        }
    }

    public func unsnoozeAttention(_ item: DevAttentionItem) async {
        await optimisticAttention("unsnooze", body: ["id": .string(item.id)]) { applyLocalAttentionUnsnooze(id: item.id) }
    }

    public func dismissAttention(_ item: DevAttentionItem) async {
        await optimisticAttention("dismiss", body: ["id": .string(item.id), "itemAt": .string(item.itemAtString)]) {
            applyLocalAttentionChange(id: item.id, snoozedUntil: nil, dismiss: true)
        }
    }

    func applyLocalAttentionChange(id: String, snoozedUntil: Date?, dismiss: Bool) {
        var snap = effectiveAttention
        guard let idx = snap.items.firstIndex(where: { $0.id == id }) else { return }
        var moved = snap.items.remove(at: idx)
        if !dismiss, let until = snoozedUntil { moved.snoozedUntil = until; snap.snoozed.insert(moved, at: 0) }
        snap.counts = DevAttentionSnapshot.computeCounts(items: snap.items, snoozed: snap.snoozed)
        attention = snap
    }

    func applyLocalAttentionUnsnooze(id: String) {
        var snap = effectiveAttention
        guard let idx = snap.snoozed.firstIndex(where: { $0.id == id }) else { return }
        var restored = snap.snoozed.remove(at: idx); restored.snoozedUntil = nil
        snap.items.append(restored)
        snap.items.sort { ($0.kind.priority, -$0.at.timeIntervalSince1970, $0.id) < ($1.kind.priority, -$1.at.timeIntervalSince1970, $1.id) }
        snap.counts = DevAttentionSnapshot.computeCounts(items: snap.items, snoozed: snap.snoozed)
        attention = snap
    }

    public func pruneWorktrees(host: String, repoPath: String, force: Bool = false) async -> DevPruneWorktreesResult? {
        await performDevAction("pruneWorktrees", ["host": .string(host), "repoPath": .string(repoPath), "force": .bool(force)])
    }

    // MARK: - Usage & Rate Limits

    public func loadSessionUsage() async {
        guard !loadingUsage, let client = client() else { return }
        sessionUsageGen += 1; let gen = sessionUsageGen
        loadingUsage = true; lastUsageRefreshAt = .now
        defer { if gen == sessionUsageGen { loadingUsage = false } }
        guard let raw: JSONValue = try? await client.view("usage", query: ["period": "7d"]), gen == sessionUsageGen else { return }
        let report = UsageReport(raw), fetchedAt = Date.now
        lastUsageSnapshotFetchedAt = fetchedAt; usageSnapshot = report; usageReportsByPeriod["7d"] = report
        sessionUsage = report.sessionMap
        pruneStaleLiveRateLimits(against: report, now: fetchedAt)
        notifyLiveActivity()
    }

    func pruneStaleLiveRateLimits(against report: UsageReport?, now: Date = .now) {
        let accounts = report?.byAccount ?? []
        let familyTimes = Dictionary(accounts.compactMap { row -> (String, Date)? in
            guard let t = row.lastReadingAt, let fam = UsageProviderFamily.of(vendor: row.vendor, providerId: row.providerId, account: row.account) else { return nil }
            return ("\(fam.rawValue):\(row.account.lowercased())", t)
        }, uniquingKeysWith: max)
        let vendorTimes = Dictionary(accounts.compactMap { row -> (String, Date)? in
            row.lastReadingAt.map { ("\(row.resolvedVendor.rawValue):\(row.account.lowercased())", $0) }
        }, uniquingKeysWith: max)
        let byFamily = Dictionary(grouping: accounts) { UsageProviderFamily.of(vendor: $0.vendor, providerId: $0.providerId, account: $0.account) }
        let byVendor = Dictionary(grouping: accounts, by: \.resolvedVendor)

        func superseded(_ soleAccounts: [UsageAccountRow]?, readingAt: Date?) -> Bool {
            guard let rows = soleAccounts, Set(rows.map { $0.account.lowercased() }).count == 1,
                  let soleAt = rows.compactMap(\.lastReadingAt).max() else { return false }
            guard let readingAt else { return true }
            return soleAt >= readingAt
        }

        liveRateLimits = liveRateLimits.filter { _, r in
            guard let anchor = r.at ?? r.receivedAt, now.timeIntervalSince(anchor) <= UsageChipsSnapshot.liveReadingMaxAgeSeconds else { return false }
            let fiveExp = r.fiveHour?.resetsAtDate.map { $0 <= now } ?? false
            let sevenExp = r.sevenDay?.resetsAtDate.map { $0 <= now } ?? false
            if (r.fiveHour != nil || r.sevenDay != nil) && (r.fiveHour == nil || fiveExp) && (r.sevenDay == nil || sevenExp) { return false }
            let fam = UsageProviderFamily.of(vendor: r.rawVendor ?? r.vendor.rawValue, account: r.account)
            if let acct = r.account?.nonEmptyTrimmed?.lowercased() {
                if let serverAt = fam.flatMap({ familyTimes["\($0.rawValue):\(acct)"] }) ?? vendorTimes["\(r.vendor.rawValue):\(acct)"] {
                    guard let rat = r.at, serverAt < rat else { return false }
                }
            } else if let fam {
                if superseded(byFamily[fam], readingAt: r.at) { return false }
            } else if superseded(byVendor[r.vendor], readingAt: r.at) {
                return false
            }
            return true
        }
    }

    func pruneLiveRateLimits(against report: UsageReport, now: Date) { pruneStaleLiveRateLimits(against: report, now: now) }

    public func refreshUsageIfStale(minInterval: TimeInterval = 60) async {
        guard Date.now.timeIntervalSince(lastUsageRefreshAt) >= minInterval else { return }
        await loadSessionUsage()
    }

    public func setAppActive(_ active: Bool, refreshIfStale: Bool = false) {
        let wasInactive = !isAppActive; isAppActive = active
        if active { resumeActiveWaiters() }
        if refreshIfStale && active && wasInactive && Date.now.timeIntervalSince(lastUsageRefreshAt) > 180 {
            Task { [weak self] in await self?.loadSessionUsage() }
        }
    }

    private func runUsageRefreshLoop() async {
        while !Task.isCancelled {
            try? await Task.sleep(for: .seconds(180))
            guard !Task.isCancelled else { return }
            guard client() != nil else { usageRefreshTask = nil; return }
            if isAppActive { await loadSessionUsage() }
        }
    }

    public func pingHosts(force: Bool = false) async {
        guard !pingingHosts, let client = client(), force || Date.now.timeIntervalSince(lastPingAt) >= 60 else { return }
        pingingHosts = true; lastPingAt = .now; defer { pingingHosts = false }
        if let r: JSONValue = try? await client.action("devstudio", "pingHosts", [:]),
           let fresh: [DevHost] = r["hosts"]?.decode(), !fresh.isEmpty { hosts = fresh }
    }

    // MARK: - Open Asks Reconciliation & Answering

    public func loadOpenAsks(host: String? = nil) async {
        guard let client = client() else { return }
        asksGen += 1; let gen = asksGen, liveSince = askLiveSeq, cachedAtStart = cachedPendingAsks()
        let scopedHosts: Set<String>? = host.flatMap { raw in
            let s = Set(raw.split(separator: ",").map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty })
            return s.isEmpty ? nil : s
        }
        var q = ["asks": "1"]
        if let scopedHosts { q["host"] = scopedHosts.sorted().joined(separator: ",") }
        guard let resp: DevOpenAsksResponse = try? await client.view("devstudio", query: q), gen == asksGen, let list = resp.asks else { return }
        applyAuthoritativeOpenAsks(list.filter(\.isPending), scopedHosts: scopedHosts, liveSince: liveSince, cachedAtStart: cachedAtStart)
    }

    private func cachedPendingAsks() -> [String: DevOwnerAsk] {
        var out: [String: DevOwnerAsk] = [:]
        func add(_ a: DevOwnerAsk, sid: String?, host: String?) {
            guard a.isPending, !a.id.isEmpty, out[a.id] == nil else { return }
            out[a.id] = enrichAsk(a, sid: sid, host: host)
        }
        func addWaiting(_ w: DevWaiting?, sid: String, host: String) {
            guard let w, w.isOwnerAsk, !w.id.isEmpty else { return }
            add(DevOwnerAsk(id: w.id, question: w.title, sessionId: sid, host: host, at: w.since), sid: sid, host: host)
        }
        for a in openAsks { add(a, sid: nil, host: nil) }
        for (sid, list) in sessionAsks { for a in list { add(a, sid: sid, host: nil) } }
        for (sid, d) in details {
            for a in (d.ownerAsks ?? []) + (d.turns ?? []).flatMap({ $0.ownerAsks ?? [] }) { add(a, sid: sid, host: d.host) }
            if let a = d.latestAsk { add(a, sid: sid, host: d.host) }
            addWaiting(d.waiting, sid: sid, host: d.host)
        }
        for s in sessions {
            if let a = s.latestAsk { add(a, sid: s.id, host: s.host) }
            addWaiting(s.waiting, sid: s.id, host: s.host)
        }
        return out
    }

    func applyAuthoritativeOpenAsks(_ fresh: [DevOwnerAsk], scopedHosts: Set<String>?, liveSince: Int, cachedAtStart: [String: DevOwnerAsk]) {
        asksLoadedFromServer = true
        if let scopedHosts { asksLoadedHosts.formUnion(scopedHosts) } else { asksLoadedAllHosts = true }
        let offline = Set(hosts.filter { !$0.online }.map(\.id))
        func inScope(_ a: DevOwnerAsk) -> Bool {
            let h = askHost(a)
            if let h, offline.contains(h) { return false }
            guard let scopedHosts else { return true }
            return h.map(scopedHosts.contains) ?? false
        }
        func touchedLive(_ id: String) -> Bool { (askLiveTouched[id] ?? Int.min) > liveSince }
        var next: [DevOwnerAsk] = [], nextIds = Set<String>()
        for a in fresh where !nextIds.contains(a.id) {
            if touchedLive(a.id) {
                guard let live = openAsks.first(where: { $0.id == a.id }) else { continue }
                next.append(Self.preferRicherAsk(live, a))
            } else { next.append(a) }
            nextIds.insert(a.id)
        }
        for a in openAsks where !nextIds.contains(a.id) && a.isPending && (!inScope(a) || touchedLive(a.id) || cachedAtStart[a.id] == nil) {
            next.append(a); nextIds.insert(a.id)
        }
        let revived = locallyExpiredAskIds.intersection(nextIds)
        if !revived.isEmpty { locallyExpiredAskIds.subtract(revived); setCachedAskState(revived, from: "expired", to: "pending") }
        openAsks = next
        let stale = Set(cachedAtStart.values.filter { !nextIds.contains($0.id) && !touchedLive($0.id) && inScope($0) }.map(\.id))
        if !stale.isEmpty { expireStaleAsks(stale, cachedAtStart: cachedAtStart) }
        for ask in openAsks { if let pid = ask.parentSessionId, pid != ask.sessionId, details[pid] != nil { upsertSessionAsk(ask, for: pid) } }
        askLiveTouched = askLiveTouched.filter { $0.value > liveSince }
    }

    private func expireStaleAsks(_ stale: Set<String>, cachedAtStart: [String: DevOwnerAsk]) {
        locallyExpiredAskIds.formUnion(stale)
        setCachedAskState(stale, from: "pending", to: "expired")
        let affected = Set(stale.compactMap { cachedAtStart[$0] }.flatMap { [$0.sessionId, $0.parentSessionId].compactMap { $0 } })
        func reconcile(_ row: inout DevSession) -> Bool {
            var changed = false
            if let la = row.latestAsk, stale.contains(la.id) { row.latestAsk = nil; changed = true }
            if let w = row.waiting, w.isOwnerAsk, stale.contains(w.id) { row.waiting = nil; changed = true }
            guard changed || affected.contains(row.id) else { return false }
            let rem = rawOpenAsks(for: row.id)
            if let cur = row.openAsks, cur > rem.count { row.openAsks = rem.isEmpty ? nil : rem.count; changed = true }
            if row.latestAsk == nil, let first = rem.first { row.latestAsk = first; changed = true }
            return changed
        }
        var rowsChanged = false
        for i in sessions.indices { var row = sessions[i]; if reconcile(&row) { sessions[i] = row; rowsChanged = true } }
        for sid in Array(details.keys) { if var d = details[sid], reconcile(&d) { details[sid] = d } }
        if rowsChanged { publish() }
    }

    @discardableResult
    public func answerAsk(_ sessionId: String? = nil, askId: String, choice: String? = nil, text: String? = nil) async -> Bool {
        let item = DevOwnerAskAnswer(askId: askId, sessionId: sessionId, choice: choice, text: text)
        let wire = item.wireFields
        guard let effAnswer = wire.answer, !answeringAskIds.contains(askId) else { return false }
        answeringAskIds.insert(askId); defer { answeringAskIds.remove(askId) }
        let prevError = error; lastAskError = nil
        let body = item.wireJSON(defaultSessionId: sessionId)
        guard let r = await act("answerAsk", body) else { lastAskError = error; error = prevError; return false }
        let returnedAsk: DevOwnerAsk? = r["ask"]?.decode()
        let targetSid = r["sessionId"]?.string ?? returnedAsk?.sessionId ?? sessionId ?? ""
        applyAnsweredAskLocally(targetSid, askId: askId, answer: returnedAsk?.resolvedAnswer ?? effAnswer,
                                choice: returnedAsk?.choice ?? wire.choice, answeredAt: returnedAsk?.answeredAt ?? .now, returnedAsk: returnedAsk)
        async let a: () = loadAttention(host: hostFilter)
        async let o: () = loadOpenAsks(host: hostFilter)
        _ = await (a, o)
        return true
    }

    @discardableResult
    public func answerAsk(_ sessionId: String, askId: String, answer: String) async -> Bool {
        await answerAsk(sessionId, askId: askId, choice: nil, text: answer)
    }

    /// Submits multiple pending owner-ask answers in one order-preserving batch.
    /// Uses `POST views/devstudio/answerAsks` when supported by the server and falls back cleanly
    /// to sequential single-ask calls on older servers.
    @discardableResult
    public func answerAsks(
        _ answers: [DevOwnerAskAnswer],
        defaultSessionId: String? = nil,
        asks: [DevOwnerAsk]? = nil,
        allowPartial: Bool = false
    ) async -> DevOwnerAskBatchResult {
        await answerAsks(
            DevOwnerAskBatchPayload(sessionId: defaultSessionId, answers: answers),
            asks: asks,
            allowPartial: allowPartial
        )
    }

    @discardableResult
    public func answerAsks(
        _ payload: DevOwnerAskBatchPayload,
        asks: [DevOwnerAsk]? = nil,
        allowPartial: Bool = false
    ) async -> DevOwnerAskBatchResult {
        let validated: DevOwnerAskBatchPayload
        do {
            validated = try payload.validate(against: asks, allowPartial: allowPartial)
        } catch let validationError as DevOwnerAskBatchValidationError {
            lastAskError = validationError.localizedDescription
            return DevOwnerAskBatchResult(results: [], usedBatchEndpoint: false, validationError: validationError)
        } catch {
            lastAskError = error.localizedDescription
            return DevOwnerAskBatchResult(results: [], usedBatchEndpoint: false)
        }

        let activeItems = validated.answers.filter { !answeringAskIds.contains($0.askId) }
        guard !activeItems.isEmpty else {
            return DevOwnerAskBatchResult(results: [], usedBatchEndpoint: false)
        }
        let activePayload = DevOwnerAskBatchPayload(sessionId: validated.sessionId, answers: activeItems)
        let activeIds = Set(activeItems.map(\.askId))
        answeringAskIds.formUnion(activeIds)
        defer { answeringAskIds.subtract(activeIds) }

        let prevError = error
        lastAskError = nil

        switch await actResult("answerAsks", activePayload.wireBody()) {
        case .success(let response):
            let itemResults = Self.parseBatchAskResponse(response, submitted: activeItems, defaultSessionId: activePayload.sessionId)
            var anySucceeded = false
            var firstFailure: String?
            for (item, outcome) in zip(activeItems, itemResults) {
                if outcome.succeeded {
                    anySucceeded = true
                    let targetSid = outcome.sessionId ?? outcome.ask?.sessionId ?? item.normalizedSessionId ?? activePayload.sessionId ?? ""
                    let effAnswer = outcome.ask?.resolvedAnswer ?? item.resolvedAnswer ?? ""
                    applyAnsweredAskLocally(
                        targetSid,
                        askId: item.askId,
                        answer: effAnswer,
                        choice: outcome.ask?.choice ?? item.wireFields.choice,
                        answeredAt: outcome.ask?.answeredAt ?? .now,
                        returnedAsk: outcome.ask
                    )
                } else if firstFailure == nil {
                    firstFailure = outcome.error ?? "일부 답변을 보내지 못했어요."
                }
            }
            lastAskError = firstFailure
            error = prevError
            if anySucceeded {
                async let a: () = loadAttention(host: hostFilter)
                async let o: () = loadOpenAsks(host: hostFilter)
                _ = await (a, o)
            }
            return DevOwnerAskBatchResult(results: itemResults, usedBatchEndpoint: true)

        case .failure(let err) where Self.shouldFallbackToSingleAsk(err):
            var itemResults: [DevOwnerAskBatchItemResult] = []
            itemResults.reserveCapacity(activeItems.count)
            var anySucceeded = false
            var firstFailure: String?
            for item in activeItems {
                let singleBody = item.wireJSON(defaultSessionId: activePayload.sessionId)
                switch await actResult("answerAsk", singleBody) {
                case .success(let r):
                    let returnedAsk: DevOwnerAsk? = r["ask"]?.decode()
                    let targetSid = r["sessionId"]?.string ?? returnedAsk?.sessionId ?? item.normalizedSessionId ?? activePayload.sessionId ?? ""
                    let effAnswer = returnedAsk?.resolvedAnswer ?? item.resolvedAnswer ?? ""
                    applyAnsweredAskLocally(
                        targetSid,
                        askId: item.askId,
                        answer: effAnswer,
                        choice: returnedAsk?.choice ?? item.wireFields.choice,
                        answeredAt: returnedAsk?.answeredAt ?? .now,
                        returnedAsk: returnedAsk
                    )
                    anySucceeded = true
                    itemResults.append(DevOwnerAskBatchItemResult(
                        askId: item.askId,
                        sessionId: targetSid.isEmpty ? nil : targetSid,
                        succeeded: true,
                        ask: returnedAsk
                    ))
                case .failure(let singleErr):
                    let msg = singleErr.localizedDescription
                    if firstFailure == nil { firstFailure = msg }
                    itemResults.append(DevOwnerAskBatchItemResult(
                        askId: item.askId,
                        sessionId: item.normalizedSessionId ?? activePayload.sessionId,
                        succeeded: false,
                        error: msg
                    ))
                }
            }
            lastAskError = firstFailure
            error = prevError
            if anySucceeded {
                async let a: () = loadAttention(host: hostFilter)
                async let o: () = loadOpenAsks(host: hostFilter)
                _ = await (a, o)
            }
            return DevOwnerAskBatchResult(results: itemResults, usedBatchEndpoint: false)

        case .failure(let err):
            let msg = err.localizedDescription
            lastAskError = msg
            error = prevError
            let failed = activeItems.map {
                DevOwnerAskBatchItemResult(
                    askId: $0.askId,
                    sessionId: $0.normalizedSessionId ?? activePayload.sessionId,
                    succeeded: false,
                    error: msg
                )
            }
            return DevOwnerAskBatchResult(results: failed, usedBatchEndpoint: true)
        }
    }

    private static func shouldFallbackToSingleAsk(_ error: Error) -> Bool {
        guard let apiError = error as? APIError else { return false }
        switch apiError {
        case .notFound:
            return true
        case .server(let status, let code, let message):
            if status == 404 || status == 405 || status == 501 { return true }
            let normalizedCode = code?.lowercased() ?? ""
            if ["unknown_action", "unsupported_action", "invalid_action", "not_found"].contains(normalizedCode) {
                return true
            }
            if status == 400, let msg = message?.lowercased(),
               msg.contains("unknown action") || msg.contains("unsupported action") {
                return true
            }
            return false
        default:
            return false
        }
    }

    private static func parseBatchAskResponse(
        _ response: JSONValue,
        submitted: [DevOwnerAskAnswer],
        defaultSessionId: String?
    ) -> [DevOwnerAskBatchItemResult] {
        if let resultEntries = response["results"]?.array, !resultEntries.isEmpty {
            var byId: [String: JSONValue] = [:]
            for entry in resultEntries {
                if let aid = entry["askId"]?.string ?? entry["id"]?.string {
                    byId[aid] = entry
                }
            }
            return submitted.map { item in
                guard let entry = byId[item.askId] else {
                    return DevOwnerAskBatchItemResult(
                        askId: item.askId,
                        sessionId: item.normalizedSessionId ?? defaultSessionId,
                        succeeded: false,
                        error: "서버 응답에 해당 질문 결과가 없어요."
                    )
                }
                let returnedAsk: DevOwnerAsk? = entry["ask"]?.decode()
                let errMsg = entry["error"]?.string ?? entry["error"]?["message"]?.string
                let ok = entry["ok"]?.bool ?? (errMsg == nil)
                let sid = entry["sessionId"]?.string ?? returnedAsk?.sessionId ?? item.normalizedSessionId ?? defaultSessionId
                return DevOwnerAskBatchItemResult(
                    askId: item.askId,
                    sessionId: sid,
                    succeeded: ok,
                    ask: returnedAsk,
                    error: ok ? nil : (errMsg ?? "답변을 보내지 못했어요.")
                )
            }
        }

        let askEntries = response["asks"]?.array ?? response["answered"]?.array ?? []
        if !askEntries.isEmpty {
            var byId: [String: DevOwnerAsk] = [:]
            for entry in askEntries {
                if let ask: DevOwnerAsk = entry.decode() {
                    byId[ask.id] = ask
                }
            }
            return submitted.map { item in
                if let ask = byId[item.askId] {
                    return DevOwnerAskBatchItemResult(
                        askId: item.askId,
                        sessionId: ask.sessionId ?? item.normalizedSessionId ?? defaultSessionId,
                        succeeded: true,
                        ask: ask
                    )
                }
                return DevOwnerAskBatchItemResult(
                    askId: item.askId,
                    sessionId: item.normalizedSessionId ?? defaultSessionId,
                    succeeded: false,
                    error: "이미 답했거나 만료된 질문이에요."
                )
            }
        }

        return submitted.map { item in
            DevOwnerAskBatchItemResult(
                askId: item.askId,
                sessionId: item.normalizedSessionId ?? defaultSessionId,
                succeeded: true
            )
        }
    }

    func applyAnsweredAskLocally(_ sessionId: String, askId: String, answer: String, choice: String? = nil,
                                 answeredAt: Date = .now, returnedAsk: DevOwnerAsk? = nil) {
        clearAskDraft(for: askId)
        let existingOpen = openAsks.first(where: { $0.id == askId })
        markAskLive(askId); locallyExpiredAskIds.remove(askId); openAsks.removeAll { $0.id == askId }
        var affectedIds = Set([sessionId, returnedAsk?.sessionId, returnedAsk?.parentSessionId, existingOpen?.sessionId, existingOpen?.parentSessionId]
            .compactMap { $0 }.filter { !$0.isEmpty })
        func markAnswered(_ a: inout DevOwnerAsk) {
            a.state = "answered"; a.answer = answer; if let choice { a.choice = choice }; a.answeredAt = answeredAt
        }
        for (sid, list) in sessionAsks {
            if let idx = list.firstIndex(where: { $0.id == askId }) {
                affectedIds.insert(sid)
                var u = returnedAsk.map { Self.preferRicherAsk(list[idx], $0) } ?? list[idx]
                markAnswered(&u); sessionAsks[sid]?[idx] = u
            }
        }
        if var settled = returnedAsk ?? existingOpen ?? details[sessionId]?.latestAsk.flatMap({ $0.id == askId ? $0 : nil })
            ?? sessions.first(where: { $0.latestAsk?.id == askId })?.latestAsk {
            markAnswered(&settled)
            for tid in Set([settled.parentSessionId, settled.sessionId, sessionId.isEmpty ? nil : sessionId].compactMap { $0 }) where details[tid] != nil {
                let inTurns = (details[tid]?.turns ?? []).contains { $0.ownerAsks?.contains(where: { $0.id == askId }) == true }
                if !inTurns { upsertSessionAsk(settled, for: tid) }
            }
        }
        affectedIds.formUnion(mutateDetailAsks { a in guard a.id == askId else { return false }; markAnswered(&a); return true })
        for s in sessions where s.latestAsk?.id == askId || s.waiting?.id == askId { affectedIds.insert(s.id) }
        settleAskOnSessions(affectedIds, askId: askId)
    }

    // MARK: - Foreground Reconnect & Usage Chips Polling

    private func cancelAllStreams() {
        listStreamId = nil; listStream?.cancel(); listStream = nil
        for id in Array(sessionStreams.keys) { sessionStreamIds[id] = nil; sessionStreams[id]?.cancel(); sessionStreams[id] = nil }
    }

    private func armStreams() {
        guard client() != nil else { return }
        if listStream == nil { startListStream() }
        if usageRefreshTask == nil { usageRefreshTask = Task { [weak self] in await self?.runUsageRefreshLoop() } }
        for id in openedOrder where details[id] != nil { follow(id, reconnecting: true) }
    }

    public func reconnectOnForeground() async {
        setAppActive(true); reconnectGen += 1; let gen = reconnectGen
        cancelAllStreams(); armStreams()
        async let r: () = reload()
        async let a: () = loadAttention(host: hostFilter)
        async let o: () = loadOpenAsks(host: hostFilter)
        async let u: () = loadSessionUsage()
        async let p: () = pingHosts(force: false)
        _ = await (r, a, o, u, p)
        guard gen == reconnectGen else { return }
        if listStream == nil, client() != nil { startListStream() }
        if usageRefreshTask == nil, client() != nil { usageRefreshTask = Task { [weak self] in await self?.runUsageRefreshLoop() } }
    }

    @discardableResult
    public func syncConnection(config: ServerConfig?) -> Bool {
        let next = config.map { ConnectionIdentity(baseURL: $0.baseURL, deviceId: $0.deviceId, token: $0.token) }
        if !hasInitializedUsageToken {
            hasInitializedUsageToken = true; lastUsageChipsToken = config?.token; lastConnectionIdentity = next
            guard let cfg = config else { disconnect(); return false }
            if usesScopedListCache { DevWorkspaceLayoutStore.shared.setScope(AppStore.cacheScope(cfg)) }
            if diffAnnotations.isEmpty { loadScopedAnnotationsFromDisk() }
            return true
        }
        guard next != lastConnectionIdentity else { return false }
        let prev = lastConnectionIdentity; lastConnectionIdentity = next; lastUsageChipsToken = config?.token
        guard let cfg = config else { disconnect(); return false }
        if usesScopedListCache { DevWorkspaceLayoutStore.shared.setScope(AppStore.cacheScope(cfg)) }
        if let prev, !cfg.deviceId.isEmpty, prev.deviceId == cfg.deviceId, prev.token == cfg.token, prev.baseURL != cfg.baseURL {
            cancelAllStreams(); armStreams(); return true
        }
        disconnect(); loadScopedAnnotationsFromDisk()
        return true
    }

    internal var isUsageChipsPollingActive: Bool { usageChipsPollTask.map { !$0.isCancelled } ?? false }

    private func startUsageChipsPollingTask(triggerImmediate: Bool = true) {
        usageChipsPollTask?.cancel()
        usageChipsPollTask = Task { [weak self] in
            if triggerImmediate { guard let self else { return }; await self.loadUsageChips(force: false) }
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(60))
                guard !Task.isCancelled, let self else { break }
                if self.isAppActive { await self.loadUsageChips(force: false) }
            }
        }
    }

    @discardableResult
    public func resetUsageChipsStateIfTokenChanged(_ token: String?) -> Bool {
        if let cfg = client()?.config, (token == nil || token == cfg.token) { return syncConnection(config: token == nil ? nil : cfg) }
        if !hasInitializedUsageToken {
            hasInitializedUsageToken = true; lastUsageChipsToken = token
            if token == nil { lastConnectionIdentity = nil; disconnect() }
            return token != nil
        }
        guard token != lastUsageChipsToken else { return false }
        lastUsageChipsToken = token; lastConnectionIdentity = nil; disconnect()
        return token != nil
    }

    public func resetUsageChipsState() {
        usageChipsGen += 1; sessionUsageGen += 1
        usageChipsPollTask?.cancel(); usageChipsPollTask = nil
        dailyUsageSnapshot = nil; usageSnapshot = nil; usageReportsByPeriod = [:]; cachedPurposeLabels = [:]
        sessionUsage = [:]; liveRateLimits = [:]; usageUpdatedAt = nil; usageRefreshError = nil
        refreshingUsage = false; loadingUsage = false
        lastUsageRefreshAt = .distantPast; lastUsageSnapshotFetchedAt = .distantPast
        lastUsageChipsFetchAt = .distantPast; lastUsageChipsAttemptAt = .distantPast; lastSseUsageChipsRefreshAt = .distantPast
        if usageChipsPollObservers > 0, client() != nil { startUsageChipsPollingTask() }
    }

    public func retainUsageChipsPolling(triggerImmediate: Bool = true) {
        usageChipsPollObservers += 1
        if usageChipsPollTask == nil || usageChipsPollTask?.isCancelled == true { startUsageChipsPollingTask(triggerImmediate: triggerImmediate) }
        else if triggerImmediate { Task { [weak self] in await self?.loadUsageChips(force: false) } }
    }

    public func releaseUsageChipsPolling() {
        usageChipsPollObservers = max(0, usageChipsPollObservers - 1)
        if usageChipsPollObservers == 0 { usageChipsPollTask?.cancel(); usageChipsPollTask = nil }
    }

    private func applyDailyUsageReport(_ report: UsageReport, at now: Date) {
        dailyUsageSnapshot = report; usageReportsByPeriod["day"] = report
        pruneStaleLiveRateLimits(against: report, now: now)
        lastUsageChipsFetchAt = now; lastUsageChipsAttemptAt = now; usageUpdatedAt = now; usageRefreshError = nil
        notifyLiveActivity()
    }

    public func cachedUsageReport(for period: String) -> UsageReport? {
        usageReportsByPeriod[period] ?? (period == "day" ? dailyUsageSnapshot : period == "7d" ? usageSnapshot : nil)
    }

    public func cacheUsageReport(_ report: UsageReport, for period: String, now: Date = .now) {
        usageReportsByPeriod[period] = report
        if period == "day" {
            ingestDailyUsageReport(report, now: now)
        } else if period == "7d" {
            sessionUsageGen += 1; loadingUsage = false; lastUsageRefreshAt = now; lastUsageSnapshotFetchedAt = now
            usageSnapshot = report; sessionUsage = report.sessionMap
            pruneStaleLiveRateLimits(against: report, now: now)
        }
    }

    public func cachePurposeLabels(_ labels: [String: String]) { if !labels.isEmpty { cachedPurposeLabels = labels } }

    public func refreshModels() async {
        guard let client = client() else { return }
        async let listReload: () = reload()
        async let modelView: JSONValue? = try? client.view("models", query: ["fresh": "1"])
        let (_, m) = await (listReload, modelView)
        if let m {
            let map = Dictionary(uniqueKeysWithValues: (m["purposes"]?.array ?? []).compactMap { p -> (String, String)? in
                guard let k = p["prefix"]?.string, let l = p["label"]?.string else { return nil }; return (k, l)
            })
            if !map.isEmpty { cachedPurposeLabels = map }
        }
    }

    public func ingestDailyUsageReport(_ report: UsageReport, now: Date = .now) {
        usageChipsGen += 1; refreshingUsage = false; applyDailyUsageReport(report, at: now)
    }

    public func loadUsageChips(force: Bool = false) async {
        guard let client = client() else { return }
        if !force && (refreshingUsage || Date.now.timeIntervalSince(lastUsageChipsFetchAt) < 15 || Date.now.timeIntervalSince(lastUsageChipsAttemptAt) < 5) { return }
        usageChipsGen += 1; let gen = usageChipsGen; lastUsageChipsAttemptAt = .now; refreshingUsage = true
        defer { if gen == usageChipsGen { refreshingUsage = false } }
        do {
            let raw: JSONValue = try await client.view("usage", query: force ? ["period": "day", "fresh": "1"] : ["period": "day"])
            guard gen == usageChipsGen else { return }
            applyDailyUsageReport(UsageReport(raw), at: .now)
        } catch where Self.isCancellation(error) {
        } catch {
            if gen == usageChipsGen { usageRefreshError = Self.localizedUsageErrorMessage(error) }
        }
    }

    private static func localizedUsageErrorMessage(_ error: Error) -> String {
        if let desc = (error as? APIError)?.errorDescription, !desc.isEmpty { return desc }
        if let urlErr = error as? URLError {
            return switch urlErr.code {
            case .notConnectedToInternet, .networkConnectionLost, .dataNotAllowed: "네트워크 연결을 확인해 주세요."
            case .timedOut: "서버 응답이 지연되고 있어요."
            case .cannotConnectToHost, .cannotFindHost: "서버에 연결할 수 없어요."
            default: "네트워크 오류가 발생했어요. 잠시 후 다시 시도해 주세요."
            }
        }
        return "사용량 정보를 불러오지 못했어요. 잠시 후 다시 시도해 주세요."
    }

    public func applyLiveRateLimit(_ reading: DevLiveRateLimitReading, now: Date = .now) {
        if let ts = reading.at, now.timeIntervalSince(ts) > UsageChipsSnapshot.liveReadingMaxAgeSeconds { return }
        var stamped = reading
        if let explicitAt = stamped.at { stamped.at = min(explicitAt, now) }
        stamped.receivedAt = now
        if let prevAt = liveRateLimits[stamped.key]?.at {
            if let newAt = stamped.at { guard newAt >= prevAt else { return } }
            else { guard now.timeIntervalSince(prevAt) > 60 else { return } }
        }
        liveRateLimits[stamped.key] = stamped
        notifyLiveActivity()
        if usageRefreshError == nil, let ts = stamped.at, usageUpdatedAt.map({ ts > $0 }) ?? true { usageUpdatedAt = ts }
        if isAppActive && usageChipsPollObservers > 0 && !refreshingUsage && now.timeIntervalSince(lastSseUsageChipsRefreshAt) > 45 {
            lastSseUsageChipsRefreshAt = now; Task { [weak self] in await self?.loadUsageChips(force: false) }
        }
        if isAppActive && !loadingUsage && now.timeIntervalSince(lastUsageRefreshAt) > 45 {
            lastUsageRefreshAt = now; Task { [weak self] in await self?.loadSessionUsage() }
        }
    }

    // MARK: - Session Management, Participants, Attachments, PRs & Diffs

    public func rename(_ id: String, title: String) async { await act("rename", ["sessionId": .string(id), "title": .string(title)]); await reloadQuietly() }

    private func purgeSessions(_ ids: [String], includeDrafts: Bool) {
        guard !ids.isEmpty else { return }
        let idSet = Set(ids)
        for sid in ids {
            let removedRow = sessions.first(where: { $0.id == sid })
            let removedSource = removedRow?.source ?? (includeDrafts ? details[sid]?.source : nil)
            stopFollowing(sid)
            openedOrder.removeAll { $0 == sid }; detailsOrder.removeAll { $0 == sid }
            diffsOrder.removeAll { $0 == sid }; prsOrder.removeAll { $0 == sid }
            sessions.removeAll { $0.id == sid }; details[sid] = nil; sessionAsks[sid] = nil
            openAsks.removeAll { $0.sessionId == sid }; diffs[sid] = nil; prs[sid] = nil; diffAnnotations[sid] = nil
            if includeDrafts {
                lastEventIds[sid] = nil; pendingInjections.removeValue(forKey: sid)
                composerDraftText.removeValue(forKey: sid); composerDraftFiles.removeValue(forKey: sid); composerDraftSelection.removeValue(forKey: sid)
                draftTextOrder.removeAll { $0 == sid }; draftFilesOrder.removeAll { $0 == sid }; draftSelectionOrder.removeAll { $0 == sid }
            }
            if removedRow != nil { total = max(0, total - 1) }
            if let src = removedSource, let c = counts[src], c > 0 { counts[src] = c - 1 }
        }
        if var snap = attention {
            snap.items.removeAll { idSet.contains($0.sessionId) }; snap.snoozed.removeAll { idSet.contains($0.sessionId) }
            snap.counts = DevAttentionSnapshot.computeCounts(items: snap.items, snoozed: snap.snoozed); attention = snap
        }
        persistAnnotations(); publish()
    }

    @discardableResult
    public func delete(_ id: String) async -> Bool {
        guard await act("delete", ["sessionId": .string(id)]) != nil else { return false }
        purgeSessions([id], includeDrafts: true)
        return true
    }

    public func invite(_ id: String, model: String) async {
        let connGen = connectionGen
        let addD = details[id]?.participants.contains(model) == false
        let addR = sessions.first(where: { $0.id == id }).map { !$0.participants.contains(model) } ?? false
        if addD { details[id]?.participants.append(model) }
        if addR, let i = sessions.firstIndex(where: { $0.id == id }) { sessions[i].participants.append(model) }
        guard await act("invite", ["sessionId": .string(id), "model": .string(model)]) != nil else {
            if connGen == connectionGen {
                if addD { details[id]?.participants.removeAll { $0 == model } }
                if addR, let i = sessions.firstIndex(where: { $0.id == id }) { sessions[i].participants.removeAll { $0 == model } }
            }
            return
        }
    }

    public func uninvite(_ id: String, model: String) async {
        let connGen = connectionGen, prevD = details[id]?.participants, prevR = sessions.first(where: { $0.id == id })?.participants
        mutateSession(id) { $0.participants.removeAll { $0 == model } }
        guard await act("uninvite", ["sessionId": .string(id), "model": .string(model)]) != nil else {
            if connGen == connectionGen {
                if let prevD, details[id] != nil { details[id]?.participants = prevD }
                if let prevR, let i = sessions.firstIndex(where: { $0.id == id }) { sessions[i].participants = prevR }
            }
            return
        }
    }

    @discardableResult
    public func review(_ id: String, reviewer: String, focus: String) async -> Bool {
        guard await act("review", ["sessionId": .string(id), "reviewerModel": .string(reviewer), "focus": .string(focus)]) != nil else { return false }
        follow(id); return true
    }

    public func applyReview(_ id: String, turnId: String) async {
        await act("applyReview", ["sessionId": .string(id), "reviewTurnId": .string(turnId)]); follow(id)
    }

    public func message(to: String, from: String?, text: String, run: Bool) async -> Bool {
        var body: [String: JSONValue] = ["toSessionId": .string(to), "text": .string(text), "run": .bool(run)]
        if let from { body["fromSessionId"] = .string(from) }
        return await act("message", body) != nil
    }

    public func fork(_ parent: String, prompt: String, model: String, worktree: Bool, title: String?) async -> String? {
        var body: [String: JSONValue] = ["parentId": .string(parent), "prompt": .string(prompt), "model": .string(model), "worktree": .bool(worktree)]
        if let title, !title.isEmpty { body["title"] = .string(title) }
        guard let r = await act("fork", body) else { return nil }
        await reloadQuietly()
        return r["sessionId"]?.string ?? r["session"]?["id"]?.string
    }

    public func attachAllWithResults(_ files: [DevDraftAttachment]) async -> [(file: DevDraftAttachment, result: DevAttachResult)]? {
        guard !files.isEmpty else { return [] }
        error = nil
        guard let client = client() else { return nil }
        do {
            let ordered: [(file: DevDraftAttachment, result: DevAttachResult)] = try await withThrowingTaskGroup(of: (Int, DevDraftAttachment, DevAttachResult).self) { group in
                var nextIndex = 0, slots: [(DevDraftAttachment, DevAttachResult)?] = Array(repeating: nil, count: files.count)
                func enqueue(_ idx: Int) {
                    let f = files[idx]
                    group.addTask { try Task.checkCancellation(); return (idx, f, try await client.upload("dev/attach", data: f.data, contentType: f.contentType, fileName: f.name)) }
                }
                while nextIndex < min(3, files.count) { enqueue(nextIndex); nextIndex += 1 }
                do {
                    while let (idx, file, res) = try await group.next() {
                        slots[idx] = (file, res)
                        if nextIndex < files.count { enqueue(nextIndex); nextIndex += 1 }
                    }
                } catch { group.cancelAll(); throw error }
                return slots.compactMap { $0 }
            }
            return Task.isCancelled ? nil : ordered
        } catch is CancellationError { return nil }
        catch { self.error = error.localizedDescription; return nil }
    }

    public func attachAll(_ files: [DevDraftAttachment]) async -> [String]? { (await attachAllWithResults(files))?.map(\.result.id) }

    public func attach(_ data: Data, name: String, contentType: String) async -> DevAttachResult? {
        guard let client = client() else { return nil }
        do { return try await client.upload("dev/attach", data: data, contentType: contentType, fileName: name) }
        catch { self.error = error.localizedDescription; return nil }
    }

    public func loadPRs(session id: String) async {
        guard let client = client() else { return }
        let connGen = connectionGen, gen = nextRequestSeq(); prLoadGen[id] = gen
        guard let r: DevPRList = try? await client.view("devprs", query: ["session": id]), connGen == connectionGen, prLoadGen[id] == gen else { return }
        setLRU(r.prs, for: id, storage: &prs, order: &prsOrder, max: Self.maxCachedPRs)
    }

    public func loadPRs(host: String, repo: String) async -> [DevPR] {
        guard let client = client(), let r: DevPRList = try? await client.view("devprs", query: ["host": host, "repo": repo]) else { return [] }
        return r.prs
    }

    public func loadDiff(_ id: String) async {
        guard let client = client() else { return }
        let connGen = connectionGen, gen = nextRequestSeq(); diffLoadGen[id] = gen
        guard let d: DevDiff = try? await client.view("devstudio", query: ["diff": id]), connGen == connectionGen, diffLoadGen[id] == gen else { return }
        setLRU(d, for: id, storage: &diffs, order: &diffsOrder, max: Self.maxCachedDiffs)
    }

    // MARK: - #5 Inline Diff Annotations & Git Loop

    public func annotations(for sessionId: String) -> [DiffAnnotation] { diffAnnotations[sessionId] ?? [] }
    public func unresolvedAnnotations(for sessionId: String) -> [DiffAnnotation] { annotations(for: sessionId).filter { !$0.resolved } }
    public func unsentAnnotations(for sessionId: String) -> [DiffAnnotation] { annotations(for: sessionId).filter { !$0.resolved && !$0.sent } }

    private func mutateAnnotations(_ sessionId: String, create: Bool = false, _ body: (inout [DiffAnnotation]) -> Void) {
        guard var list = diffAnnotations[sessionId] ?? (create ? [] : nil) else { return }
        body(&list)
        diffAnnotations[sessionId] = list.isEmpty ? nil : list
        persistAnnotations()
    }

    public func addAnnotation(_ annotation: DiffAnnotation, to sessionId: String) { mutateAnnotations(sessionId, create: true) { $0.append(annotation) } }
    public func updateAnnotation(_ id: String, in sessionId: String, comment: String) {
        mutateAnnotations(sessionId) { if let i = $0.firstIndex(where: { $0.id == id }) { $0[i].comment = comment; $0[i].sent = false } }
    }
    public func toggleResolveAnnotation(_ id: String, in sessionId: String) {
        mutateAnnotations(sessionId) { if let i = $0.firstIndex(where: { $0.id == id }) { $0[i].resolved.toggle() } }
    }
    public func resolveAllAnnotations(for sessionId: String) { mutateAnnotations(sessionId) { for i in $0.indices { $0[i].resolved = true } } }
    public func clearAnnotations(for sessionId: String) { diffAnnotations[sessionId] = nil; persistAnnotations() }
    public func removeAnnotation(_ id: String, in sessionId: String) { mutateAnnotations(sessionId) { $0.removeAll { $0.id == id } } }

    @discardableResult
    public func sendDiffAnnotations(_ sessionId: String, targets: [String] = [], extraNote: String? = nil, includeSent: Bool = false) async -> Bool {
        let toSend = includeSent ? unresolvedAnnotations(for: sessionId) : unsentAnnotations(for: sessionId)
        let batch = DiffAnnotationFormatter.formatBatch(toSend, extraNote: extraNote, includeSent: includeSent)
        guard !batch.isEmpty else { return false }
        let snap = Dictionary(toSend.map { ($0.id, $0.comment) }, uniquingKeysWith: { _, last in last })
        guard await send(sessionId, prompt: batch, targets: targets, mode: "each", images: []) else { return false }
        mutateAnnotations(sessionId) { list in for i in list.indices where snap[list[i].id] == list[i].comment { list[i].sent = true } }
        return true
    }

    public func gitDraft(_ sessionId: String, kind: String) async -> DevGitDraft? {
        await performDevAction("gitDraft", ["sessionId": .string(sessionId), "kind": .string(kind)], key: "draft")
    }

    public func gitCommit(_ sessionId: String, message: String, stageAll: Bool = true, files: [String]? = nil) async -> DevGitCommitResult? {
        var body: [String: JSONValue] = ["sessionId": .string(sessionId), "message": .string(message), "stageAll": .bool(stageAll)]
        if let files, !files.isEmpty { body["files"] = .array(files.map(JSONValue.string)) }
        let res: DevGitCommitResult? = await performDevAction("gitCommit", body)
        if res?.committed == true { await loadDiff(sessionId) }
        return res
    }

    public func gitPush(_ sessionId: String, forceWithLease: Bool = false) async -> DevGitPushResult? {
        let res: DevGitPushResult? = await performDevAction("gitPush", ["sessionId": .string(sessionId), "forceWithLease": .bool(forceWithLease)])
        if res?.pushed == true { await loadDiff(sessionId) }
        return res
    }

    public func gitCreatePr(_ sessionId: String, title: String, body: String, base: String? = nil, draft: Bool = false) async -> DevGitCreatePrResult? {
        var req: [String: JSONValue] = ["sessionId": .string(sessionId), "title": .string(title), "body": .string(body), "draft": .bool(draft)]
        if let b = base?.trimmingCharacters(in: .whitespaces), !b.isEmpty { req["base"] = .string(b) }
        let res: DevGitCreatePrResult? = await performDevAction("gitCreatePr", req, key: "pr")
        if res != nil { await loadPRs(session: sessionId) }
        return res
    }

    @discardableResult
    public func gitFixChecks(_ sessionId: String, prNumber: Int? = nil, note: String? = nil) async -> Bool {
        var body: [String: JSONValue] = ["sessionId": .string(sessionId)]
        if let prNumber { body["prNumber"] = .number(Double(prNumber)) }
        if let note, !note.isEmpty { body["note"] = .string(note) }
        guard let r = await act("gitFixChecks", body) else { return false }
        if let s: DevSession = r["session"]?.decode() {
            if s.turns == nil && details[sessionId] != nil { mergeSummary(s, full: false) }
            else { details[sessionId] = s; reapplyLocalAskExpiry(sessionId) }
        }
        follow(sessionId)
        return true
    }

    // MARK: - #1 Fan-out & #8 Issues

    public func fanoutCreate(host: String, repoPath: String, prompt: String, models: [String], images: [String] = [],
                             title: String? = nil, baseRef: String? = nil, branchPrefix: String? = nil) async -> (fanoutId: String, sessionIds: [String])? {
        var body: [String: JSONValue] = ["host": .string(host), "repoPath": .string(repoPath), "prompt": .string(prompt), "models": .array(models.map(JSONValue.string))]
        if !images.isEmpty { body["images"] = .array(images.map(JSONValue.string)) }
        if let t = title?.trimmingCharacters(in: .whitespaces), !t.isEmpty { body["title"] = .string(t) }
        if let b = baseRef?.trimmingCharacters(in: .whitespaces), !b.isEmpty { body["baseRef"] = .string(b) }
        if let p = branchPrefix?.trimmingCharacters(in: .whitespaces), !p.isEmpty { body["branchPrefix"] = .string(p) }
        guard let r = await act("fanoutCreate", body), let fid = r["fanoutId"]?.string else { return nil }
        let sids = r["sessionIds"]?.array.compactMap(\.string) ?? []
        await loadFanouts(); await reloadQuietly()
        return (fid, sids)
    }

    public func loadFanouts() async {
        guard let client = client() else { return }
        let connGen = connectionGen; fanoutsGen += 1; let gen = fanoutsGen
        if let r: DevFanoutListResponse = try? await client.view("devstudio", query: ["fanouts": "1"]), connGen == connectionGen, fanoutsGen == gen {
            fanouts = r.fanouts
        }
    }

    @discardableResult
    public func loadFanoutCompare(_ fanoutId: String) async -> DevFanoutCompare? {
        guard let client = client() else { fanoutCompareErrors[fanoutId] = "서버에 연결되어 있지 않아요."; return nil }
        let connGen = connectionGen, gen = nextRequestSeq(); fanoutCompareGen[fanoutId] = gen
        do {
            let cmp: DevFanoutCompare = try await client.view("devstudio", query: ["fanout": fanoutId])
            guard connGen == connectionGen, fanoutCompareGen[fanoutId] == gen else { return fanoutCompares[fanoutId] }
            setLRU(cmp, for: fanoutId, storage: &fanoutCompares, order: &fanoutComparesOrder, max: Self.maxCachedFanoutCompares) { self.fanoutCompareErrors.removeValue(forKey: $0) }
            fanoutCompareErrors[fanoutId] = nil
            if let idx = fanouts.firstIndex(where: { $0.id == cmp.group.id }) { fanouts[idx] = cmp.group } else { fanouts.insert(cmp.group, at: 0) }
            return cmp
        } catch {
            if !Self.isCancellation(error), connGen == connectionGen, fanoutCompareGen[fanoutId] == gen { fanoutCompareErrors[fanoutId] = error.localizedDescription }
            return nil
        }
    }

    public func fanoutPick(fanoutId: String, winnerSessionId: String?, mode: String, hunks: [DevFanoutHunkPatch] = [],
                           discardOthers: Bool? = nil, forceDiscard: Bool = false, targetBranch: String? = nil, allowProtected: Bool = false) async -> DevFanoutPickResult? {
        var body: [String: JSONValue] = ["fanoutId": .string(fanoutId), "mode": .string(mode)]
        if let w = winnerSessionId, !w.isEmpty { body["winnerSessionId"] = .string(w) }
        if !hunks.isEmpty { body["hunks"] = .array(hunks.map { .object(["file": .string($0.file), "patch": .string($0.patch)]) }) }
        if let discardOthers { body["discardOthers"] = .bool(discardOthers); if discardOthers && forceDiscard { body["forceDiscard"] = .bool(true) } }
        if let tb = targetBranch, !tb.isEmpty { body["targetBranch"] = .string(tb) }
        if allowProtected { body["allowProtected"] = .bool(true) }
        guard let res: DevFanoutPickResult = await performDevAction("fanoutPick", body) else { return nil }
        if let discarded = res.discarded, !discarded.isEmpty { purgeSessions(discarded, includeDrafts: false) }
        await loadFanoutCompare(fanoutId); await loadFanouts(); await reloadQuietly()
        return res
    }

    @discardableResult
    public func fanoutDiscard(fanoutId: String, sessionId: String? = nil, keepSessionId: String? = nil, forceDiscard: Bool = false) async -> [String]? {
        var body: [String: JSONValue] = ["fanoutId": .string(fanoutId)]
        if forceDiscard { body["forceDiscard"] = .bool(true) }
        if let s = sessionId, !s.isEmpty { body["sessionId"] = .string(s) }
        if let k = keepSessionId, !k.isEmpty { body["keepSessionId"] = .string(k) }
        guard let r = await act("fanoutDiscard", body) else { return nil }
        let discarded = r["discarded"]?.array.compactMap(\.string) ?? []
        if !discarded.isEmpty { purgeSessions(discarded, includeDrafts: false) }
        _ = await loadFanoutCompare(fanoutId); await loadFanouts(); await reloadQuietly()
        return discarded
    }

    public func issuesKey(host: String, repo: String, state: String = "open", q: String = "") -> String {
        let base = "\(host)|\(repo)|\(state)"
        return q.nonEmptyTrimmed.map { "\(base)|q=\($0)" } ?? base
    }

    @discardableResult
    public func loadIssues(host: String? = nil, repo: String? = nil, sessionId: String? = nil, state: String = "open", q: String = "") async -> DevIssueList? {
        let effSid = sessionId?.nonEmptyTrimmed, trimmedQ = q.trimmed
        let baseKey = effSid.map { "session:\($0)|\(state)" } ?? issuesKey(host: host ?? "server", repo: repo ?? "", state: state)
        let key = trimmedQ.isEmpty ? baseKey : "\(baseKey)|q=\(trimmedQ)"
        guard let client = client() else { issuesErrors[key] = "서버에 연결되어 있지 않아요."; return nil }
        var query: [String: String] = ["state": state]
        if let effSid { query["session"] = effSid }
        else { if let host, !host.isEmpty { query["host"] = host }; if let repo, !repo.isEmpty { query["repo"] = repo } }
        if !trimmedQ.isEmpty { query["q"] = trimmedQ }
        let connGen = connectionGen, gen = nextRequestSeq(); issuesLoadGen[key] = gen
        do {
            let list: DevIssueList = try await client.view("devissues", query: query)
            guard connGen == connectionGen, issuesLoadGen[key] == gen else { return issuesByKey[key] }
            setLRU(list, for: key, storage: &issuesByKey, order: &issuesOrder, max: Self.maxCachedIssueLists) { self.issuesErrors.removeValue(forKey: $0) }
            issuesErrors[key] = nil
            return list
        } catch {
            if !Self.isCancellation(error), connGen == connectionGen, issuesLoadGen[key] == gen { issuesErrors[key] = error.localizedDescription }
            return nil
        }
    }

    public func createFromIssue(host: String, repoPath: String, issue: DevIssue, models: [String] = [], promptExtra: String? = nil, worktree: Bool = true) async -> String? {
        var issueObj: [String: JSONValue] = ["source": .string(issue.source), "identifier": .string(issue.identifier), "title": .string(issue.title), "url": .string(issue.url)]
        if let n = issue.number { issueObj["number"] = .number(Double(n)) }
        if let b = issue.body { issueObj["body"] = .string(b) }
        if let br = issue.suggestedBranch { issueObj["suggestedBranch"] = .string(br) }
        var body: [String: JSONValue] = ["host": .string(host), "repoPath": .string(repoPath), "issue": .object(issueObj), "worktree": .bool(worktree)]
        if !models.isEmpty { body["models"] = .array(models.map(JSONValue.string)); body["model"] = .string(models[0]) }
        if let extra = promptExtra?.trimmingCharacters(in: .whitespaces), !extra.isEmpty { body["promptExtra"] = .string(extra) }
        guard let r = await act("createFromIssue", body), let id = r["sessionId"]?.string else { return nil }
        let repoPrefix = "\(host)|\(repoPath)|"
        for key in Array(issuesByKey.keys) {
            let matchesTarget: Bool = key.hasPrefix(repoPrefix) || (key.hasPrefix("session:") && {
                let sid = String(key.dropFirst(8).split(separator: "|", maxSplits: 1).first ?? "")
                return session(sid).map { $0.host == host && $0.repoPath == repoPath } ?? false
            }())
            guard matchesTarget, var list = issuesByKey[key] else { continue }
            var changed = false
            for i in list.issues.indices where list.issues[i].id == issue.id && (issue.url.isEmpty || list.issues[i].url.isEmpty || list.issues[i].url == issue.url) {
                list.issues[i].linkedSessionId = id; changed = true
            }
            if changed { issuesByKey[key] = list }
        }
        await reloadQuietly()
        return id
    }

    // MARK: - Preview & Proxy URL Safety

    public func loadPreview() async { guard let client = client() else { return }; preview = try? await client.get("dev/preview") }
    public func simulatorURL(_ sim: DevPreview.Simulator) -> URL? { client()?.url("dev/preview/sim/\(sim.host)/\(sim.udid).jpg") }
    public func webURL(_ web: DevPreview.Web, path: String = "") -> URL? { proxiedWebURL(host: web.host, port: web.port, path: path) }

    public func proxiedWebURL(host: String, port: Int, path: String = "") -> URL? {
        guard let client = client(), DevPreviewTarget.isAllowedProxyPort(port),
              host.wholeMatch(of: /^[A-Za-z0-9][A-Za-z0-9_-]{0,30}$/) != nil else { return nil }
        let base = client.url("dev/web/\(host)/\(port)/")
        guard !path.isEmpty, path != "/" else { return base }
        var rawPath = path, rawFragment: String?, rawQuery: String?
        if let h = rawPath.firstIndex(of: "#") { rawFragment = String(rawPath[rawPath.index(after: h)...]); rawPath = String(rawPath[..<h]) }
        if let q = rawPath.firstIndex(of: "?") { rawQuery = String(rawPath[rawPath.index(after: q)...]); rawPath = String(rawPath[..<q]) }
        if rawPath.contains("\\") || rawPath.hasPrefix("//") || rawPath.contains("://") { return nil }
        var decodedSegments: [String] = []
        for seg in rawPath.split(separator: "/", omittingEmptySubsequences: true) {
            let dec = String(seg).removingPercentEncoding ?? String(seg)
            if dec == ".." || dec == "." || dec.contains("/") || dec.contains("\\") { return nil }
            decodedSegments.append(dec)
        }
        guard var comps = URLComponents(url: base, resolvingAgainstBaseURL: false) else { return nil }
        let basePrefix = base.path.hasSuffix("/") ? base.path : base.path + "/"
        comps.path = basePrefix + decodedSegments.joined(separator: "/") + (rawPath.hasSuffix("/") && !decodedSegments.isEmpty ? "/" : "")
        if let rq = rawQuery, !rq.isEmpty {
            if Self.isValidPercentEncoded(rq, allowed: .urlQueryAllowed) { comps.percentEncodedQuery = rq } else { comps.query = rq }
        }
        if let rf = rawFragment, !rf.isEmpty {
            if Self.isValidPercentEncoded(rf, allowed: .urlFragmentAllowed) { comps.percentEncodedFragment = rf } else { comps.fragment = rf }
        }
        guard let built = comps.url, (built.standardized.path + "/").hasPrefix(basePrefix),
              built.scheme == client.config.baseURL.scheme, client.isOwnURL(built) else { return nil }
        return built
    }

    private static func isValidPercentEncoded(_ s: String, allowed: CharacterSet) -> Bool {
        let scalars = Array(s.unicodeScalars)
        var i = 0
        let isHex: (Unicode.Scalar) -> Bool = { (0x30...0x39).contains($0.value) || (0x41...0x46).contains($0.value) || (0x61...0x66).contains($0.value) }
        while i < scalars.count {
            if scalars[i] == "%" {
                guard i + 2 < scalars.count, isHex(scalars[i + 1]), isHex(scalars[i + 2]) else { return false }
                i += 3
            } else if allowed.contains(scalars[i]) { i += 1 }
            else { return false }
        }
        return true
    }

    public func openOnSimulator(_ sim: DevPreview.Simulator, url: String) async {
        guard let client = client() else { return }
        let _: OKResponse? = try? await client.post("dev/preview/sim/\(sim.host)/\(sim.udid)/open", json: ["url": .string(url)])
    }

    // MARK: - Composer Drafts & Injections

    public func setComposerDraftText(_ text: String, for sessionId: String) {
        setLRU(text.isEmpty ? nil : text, for: sessionId, storage: &composerDraftText, order: &draftTextOrder, max: Self.maxCachedDraftSessions)
    }

    public func setComposerDraftFiles(_ files: [DevDraftAttachment], for sessionId: String) {
        setLRU(files.isEmpty ? nil : files, for: sessionId, storage: &composerDraftFiles, order: &draftFilesOrder, max: Self.maxCachedDraftSessions)
    }

    // MARK: - Owner Ask Drafts

    public func askDraft(for askId: String) -> DevOwnerAskAnswer? {
        askDrafts[askId]
    }

    public func toggleAskDraftChoice(_ choice: String, for askId: String, sessionId: String? = nil) {
        let trimmed = choice.nonEmptyTrimmed
        var entry = askDrafts[askId] ?? DevOwnerAskAnswer(askId: askId, sessionId: sessionId)
        if entry.sessionId == nil { entry.sessionId = sessionId }
        entry.choice = (entry.normalizedChoice == trimmed) ? nil : trimmed
        storeAskDraft(entry, for: askId)
    }

    public func setAskDraftChoice(_ choice: String?, for askId: String, sessionId: String? = nil) {
        var entry = askDrafts[askId] ?? DevOwnerAskAnswer(askId: askId, sessionId: sessionId)
        if entry.sessionId == nil { entry.sessionId = sessionId }
        entry.choice = choice?.nonEmptyTrimmed
        storeAskDraft(entry, for: askId)
    }

    public func setAskDraftText(_ text: String?, for askId: String, sessionId: String? = nil) {
        var entry = askDrafts[askId] ?? DevOwnerAskAnswer(askId: askId, sessionId: sessionId)
        if entry.sessionId == nil { entry.sessionId = sessionId }
        entry.text = text
        storeAskDraft(entry, for: askId)
    }

    public func clearAskDraft(for askId: String) {
        setLRU(nil, for: askId, storage: &askDrafts, order: &askDraftOrder, max: Self.maxCachedAskDrafts)
    }

    public func clearAskDrafts(for askIds: [String]) {
        for askId in askIds { clearAskDraft(for: askId) }
    }

    public func askBatchDraft(for asks: [DevOwnerAsk], optionalAskIds: Set<String> = []) -> DevOwnerAskBatchDraft {
        DevOwnerAskBatchDraft(asks: asks, existingDrafts: askDrafts, optionalAskIds: optionalAskIds)
    }

    private func storeAskDraft(_ entry: DevOwnerAskAnswer, for askId: String) {
        let hasRawText = entry.text?.isEmpty == false
        let keep = entry.normalizedChoice != nil || hasRawText
        setLRU(keep ? entry : nil, for: askId, storage: &askDrafts, order: &askDraftOrder, max: Self.maxCachedAskDrafts)
    }

    public func setComposerDraftSelection(_ selection: DevComposerSelectionDraft?, for sessionId: String) {
        setLRU(selection.flatMap { $0.isDefault ? nil : $0 }, for: sessionId, storage: &composerDraftSelection, order: &draftSelectionOrder, max: Self.maxCachedDraftSessions)
    }

    public func injectIntoComposer(_ sessionId: String, text: String, attachmentData: Data? = nil, attachmentName: String? = nil, attachmentContentType: String? = nil) {
        pendingInjections[sessionId, default: []].append(DevPendingInjection(text: text, attachmentData: attachmentData, attachmentName: attachmentName, attachmentContentType: attachmentContentType))
    }

    public func consumeInjections(for sessionId: String) -> [DevPendingInjection] { pendingInjections.removeValue(forKey: sessionId) ?? [] }
}

public struct DevComposerSelectionDraft: Sendable, Equatable {
    public var picked: String?; public var targets: [String]; public var mode: String; public var multi: Bool
    public var isDefault: Bool { picked == nil && targets.isEmpty && !multi && mode == "relay" }
    public init(picked: String? = nil, targets: [String] = [], mode: String = "relay", multi: Bool = false) {
        self.picked = picked; self.targets = targets; self.mode = mode; self.multi = multi
    }
}

public struct DevDraftAttachment: Identifiable, Sendable, Equatable {
    public let id: UUID; public var data: Data; public var name: String; public var contentType: String
    public init(id: UUID = UUID(), data: Data, name: String, contentType: String) {
        self.id = id; self.data = data; self.name = name; self.contentType = contentType
    }
}

public struct DevPendingInjection: Identifiable, Sendable, Equatable {
    public let id: UUID; public var text: String; public var attachmentData: Data?; public var attachmentName: String?; public var attachmentContentType: String?
    public init(id: UUID = UUID(), text: String, attachmentData: Data? = nil, attachmentName: String? = nil, attachmentContentType: String? = nil) {
        self.id = id; self.text = text; self.attachmentData = attachmentData; self.attachmentName = attachmentName; self.attachmentContentType = attachmentContentType
    }
}

public struct DevWorkProgress: Equatable, Sendable {
    public var done: Int; public var total: Int; public var busy: Bool; public var failed: Bool
    public init(done: Int, total: Int, busy: Bool, failed: Bool) { self.done = done; self.total = total; self.busy = busy; self.failed = failed }
}
