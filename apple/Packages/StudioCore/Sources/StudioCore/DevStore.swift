import Foundation
import Observation

/// The 개발 tab: every coding session on both Macs, live turns, PRs, diffs and previews.
@MainActor @Observable
public final class DevStore {
    public internal(set) var hosts: [DevHost] = [] { didSet { invalidateOpenAsksIndex() } }
    public private(set) var models: [DevModel] = []
    public private(set) var repos: [DevRepo] = []
    /// 개발 탭 projects (workspace project groups). Empty on servers without projects.
    public private(set) var projects: [DevProject] = []
    public private(set) var sessions: [DevSession] = [] { didSet { invalidateOpenAsksIndex() } }
    public private(set) var nextCursor: String?
    public private(set) var total = 0
    public private(set) var counts: [String: Int] = [:]
    public private(set) var loading = false
    public private(set) var loadedOnce = false
    /// The list on screen was loaded with a search or a source / host filter (so it does not show every session).
    public private(set) var listFiltered = false
    public var error: String?
    /// Sessions whose detail load failed (id → reason), so the screen can say so instead of spinning.
    public private(set) var openFailed: [String: String] = [:]

    public var query = ""
    public var sourceFilter: String? = nil
    public var hostFilter: String? = nil { didSet { invalidateOpenAsksIndex() } }
    /// Also list what the server hides by default (archived and old desktop sessions): `all=1`.
    public var showHidden = false

    /// Open session details by id, with live turns.
    public internal(set) var details: [String: DevSession] = [:] { didSet { invalidateOpenAsksIndex() } }
    public private(set) var prs: [String: [DevPR]] = [:]
    public private(set) var diffs: [String: DevDiff] = [:]
    public private(set) var preview: DevPreview?
    /// Inline diff review annotations keyed by session id (Annotate AI Diff, #5; persisted locally).
    public private(set) var diffAnnotations: [String: [DiffAnnotation]] = [:]
    /// Parallel multi-agent worktree fan-out groups & comparisons (#1).
    public private(set) var fanouts: [DevFanoutGroup] = []
    public private(set) var fanoutCompares: [String: DevFanoutCompare] = [:]
    public private(set) var fanoutCompareErrors: [String: String] = [:]
    /// Cached GitHub (+ optional Linear) issues keyed by `<host>|<repo>` or `session:<id>` (#8).
    public private(set) var issuesByKey: [String: DevIssueList] = [:]
    public private(set) var issuesErrors: [String: String] = [:]
    /// Folders, pins and archive for the list (server view `devorg`).
    public internal(set) var org = DevOrg() { didSet { invalidateOpenAsksIndex() } }
    /// Unified "Needs You" attention queue (`GET views/devstudio?attention=1`, Phase 1).
    public internal(set) var attention: DevAttentionSnapshot?
    /// Open `ask_owner` questions across all hosts (`GET views/devstudio?asks=1`, kept live via SSE).
    public internal(set) var openAsks: [DevOwnerAsk] = [] { didSet { invalidateOpenAsksIndex() } }
    /// Standalone or child-routed `owner_ask` cards per viewing session (keeps routed cards & collapsed answers visible).
    public internal(set) var sessionAsks: [String: [DevOwnerAsk]] = [:] { didSet { invalidateOpenAsksIndex() } }
    /// Latest error returned by `answerAsk` so cards can display a specific Korean toast without clobbering list errors.
    public private(set) var lastAskError: String?
    /// Latest unified usage telemetry (`GET views/usage?period=7d`, Phase 2) for per-session badges & fleet warnings.
    public internal(set) var usageSnapshot: UsageReport?
    public internal(set) var sessionUsage: [String: UsageSessionRow] = [:]
    /// Today's usage telemetry (`GET views/usage?period=day`) powering per-provider chips and account roster.
    public internal(set) var dailyUsageSnapshot: UsageReport?
    /// Per-period cached `UsageReport`s for instant, flicker-free rendering and period switching in `UsageScreen`.
    public internal(set) var usageReportsByPeriod: [String: UsageReport] = [:]
    /// Cached `views/models` purpose prefix labels so `UsageScreen` never blocks usage fetches waiting on `models`.
    public internal(set) var cachedPurposeLabels: [String: String] = [:]
    /// Live rate-limit readings pushed over `GET dev/stream` (`event: rate_limit`).
    public internal(set) var liveRateLimits: [String: DevLiveRateLimitReading] = [:]
    /// Last successful update timestamp for usage chips / live rate-limit data (used for honest "n분 전" staleness).
    public internal(set) var usageUpdatedAt: Date?
    /// Error from the most recent `views/usage?period=day` fetch, if any (last snapshot is kept visible).
    public internal(set) var usageRefreshError: String?
    /// True while `loadUsageChips` is fetching from the server.
    public private(set) var refreshingUsage = false
    /// True while an explicit host ping probe is running.
    public private(set) var pingingHosts = false
    /// In-flight `owner_ask` ids being answered (prevents duplicate submissions across top/inline cards).
    public private(set) var answeringAskIds: Set<String> = []
    /// Pending draft context/attachments sent from side panes (e.g. Browser Design Mode) into a session's composer.
    public internal(set) var pendingInjections: [String: [DevPendingInjection]] = [:]
    /// Unsent composer text preserved per session across split-pane tree transitions (LRU-capped).
    public var composerDraftText: [String: String] = [:]
    /// Unsent composer attachments preserved per session across split-pane tree transitions (LRU-capped).
    public var composerDraftFiles: [String: [DevDraftAttachment]] = [:]
    /// Unsent composer model/target/multi selection preserved per session across split-pane tree transitions (LRU-capped).
    public var composerDraftSelection: [String: DevComposerSelectionDraft] = [:]
    @ObservationIgnored private var draftTextOrder: [String] = []
    @ObservationIgnored private var draftFilesOrder: [String] = []
    @ObservationIgnored private var draftSelectionOrder: [String] = []
    public static let maxCachedDraftSessions = 20
    public static let maxCachedDetails = 40
    public static let maxCachedDiffs = 30
    public static let maxCachedPRs = 30
    public static let maxCachedIssueLists = 30
    public static let maxCachedFanoutCompares = 20

    @ObservationIgnored private var detailsOrder: [String] = []
    @ObservationIgnored private var diffsOrder: [String] = []
    @ObservationIgnored private var prsOrder: [String] = []
    @ObservationIgnored private var issuesOrder: [String] = []
    @ObservationIgnored private var fanoutComparesOrder: [String] = []

    /// Observable revision bumped whenever any open-ask input changes so memoized queries track cleanly in SwiftUI.
    private var openAsksRevision: UInt64 = 0
    private struct EffectiveOpenAsksIndex {
        var all: [DevOwnerAsk]
        var bySession: [String: [DevOwnerAsk]]
        var rawBySession: [String: [DevOwnerAsk]]
    }
    @ObservationIgnored private var cachedOpenAsksIndex: EffectiveOpenAsksIndex?

    private func invalidateOpenAsksIndex() {
        cachedOpenAsksIndex = nil
        openAsksRevision &+= 1
    }

    @ObservationIgnored private var listStream: Task<Void, Never>?
    @ObservationIgnored private var listStreamId: UUID?
    @ObservationIgnored private var usageRefreshTask: Task<Void, Never>?
    @ObservationIgnored var lastUsageRefreshAt: Date = .distantPast
    /// Timestamp of the last *successful* 7d `usageSnapshot` update (kept separate from `lastUsageRefreshAt` request throttling).
    @ObservationIgnored var lastUsageSnapshotFetchedAt: Date = .distantPast
    @ObservationIgnored var lastPingAt: Date = .distantPast
    @ObservationIgnored private var reconnectGen = 0
    @ObservationIgnored var loadingUsage = false
    /// Whether the app is currently active/foregrounded; background polling and stream reconnects pause while inactive.
    @ObservationIgnored public private(set) var isAppActive = true
    @ObservationIgnored private var activeWaiters: [UUID: CheckedContinuation<Void, Never>] = [:]
    /// Last applied SSE event ID per session so foreground reconnects resume without replaying duplicate deltas.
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
    private struct ConnectionIdentity: Equatable {
        var baseURL: URL
        var deviceId: String
        var token: String
    }
    @ObservationIgnored private var lastConnectionIdentity: ConnectionIdentity?
    /// Bumped by every reload(): only the newest one may apply its answer or clear `loading`.
    @ObservationIgnored private var reloadGen = 0
    @ObservationIgnored private var listRequestGen = 0
    @ObservationIgnored private var attentionGen = 0
    @ObservationIgnored private var asksGen = 0
    @ObservationIgnored private var asksLoadedFromServer = false { didSet { invalidateOpenAsksIndex() } }
    /// True once a global (`host == nil`) `?asks=1` load succeeded; scoped loads only cover `asksLoadedHosts`.
    @ObservationIgnored private var asksLoadedAllHosts = false { didSet { invalidateOpenAsksIndex() } }
    @ObservationIgnored private var asksLoadedHosts: Set<String> = [] { didSet { invalidateOpenAsksIndex() } }
    /// Bumped by every live `owner_ask` change (SSE event, summary upsert, local answer) so an in-flight `?asks=1`
    /// snapshot never undoes an event that arrived after the request started.
    @ObservationIgnored private var askLiveSeq = 0
    @ObservationIgnored private var askLiveTouched: [String: Int] = [:]
    /// Cached asks this client marked `expired` because the authoritative `?asks=1` list dropped them
    /// (e.g. devnode restart). Revived if the server lists them as pending again.
    @ObservationIgnored private var locallyExpiredAskIds: Set<String> = [] { didSet { invalidateOpenAsksIndex() } }
    @ObservationIgnored private var loadingMore = false
    @ObservationIgnored private var loadingEarlierIds: Set<String> = []
    @ObservationIgnored private var resyncingSessionIds: Set<String> = []
    @ObservationIgnored private var lastSessionResyncAt: [String: Date] = [:]
    /// The first-page query of the list on screen: reloading the same one keeps the pages loaded below it.
    @ObservationIgnored private var shownQuery: [String: String]?
    /// Bumped by organize(): a devorg poll that started before a change must not put the old org back.
    @ObservationIgnored var orgVersion = 0
    @ObservationIgnored var orgSaving = 0
    @ObservationIgnored var orgSerialTask: Task<Void, Never>?
    /// Invalidated by newer snapshots, live events and stopFollowing while a summary is in flight.
    @ObservationIgnored private var summaryRequests: [String: UUID] = [:]
    @ObservationIgnored private var sessionStreams: [String: Task<Void, Never>] = [:]
    @ObservationIgnored private var sessionStreamIds: [String: UUID] = [:]
    /// Monotonically incremented on every `disconnect()` (never reset) so in-flight loads from a prior server cannot overwrite a new connection.
    @ObservationIgnored var connectionGen = 0
    /// Monotonically increasing request sequence (never reset) so cleared per-key maps never reuse sequence numbers across reconnects.
    @ObservationIgnored private var requestSeq = 0
    @ObservationIgnored private var openLoadGen: [String: Int] = [:]
    @ObservationIgnored private var fanoutCompareGen: [String: Int] = [:]
    @ObservationIgnored private var issuesLoadGen: [String: Int] = [:]
    @ObservationIgnored private var diffLoadGen: [String: Int] = [:]
    @ObservationIgnored private var prLoadGen: [String: Int] = [:]
    @ObservationIgnored private var fanoutsGen = 0

    private func nextRequestSeq() -> Int {
        requestSeq += 1
        return requestSeq
    }
    @ObservationIgnored public var onSessionsChanged: (([DevSession]) -> Void)?
    @ObservationIgnored public var onSessionDone: ((DevSession) -> Void)?
    @ObservationIgnored var client: () -> APIClient?
    @ObservationIgnored let usesScopedListCache: Bool
    @ObservationIgnored private let customDiskCacheURL: URL?
    @ObservationIgnored private let usesScopedAnnotations: Bool
    @ObservationIgnored private let customAnnotationsStoreURL: URL?

    public init(client: @escaping () -> APIClient?, cacheURL: URL? = DevStore.cacheURL, annotationsCacheURL: URL? = nil) {
        self.client = client
        self.usesScopedListCache = (cacheURL == DevStore.cacheURL)
        self.customDiskCacheURL = (cacheURL == DevStore.cacheURL) ? nil : cacheURL
        self.usesScopedAnnotations = (annotationsCacheURL == DevStore.defaultAnnotationsURL)
        self.customAnnotationsStoreURL = (annotationsCacheURL == DevStore.defaultAnnotationsURL) ? nil : annotationsCacheURL

        if let cfg = client()?.config {
            lastConnectionIdentity = ConnectionIdentity(baseURL: cfg.baseURL, deviceId: cfg.deviceId, token: cfg.token)
            if usesScopedListCache {
                DevWorkspaceLayoutStore.shared.setScope(AppStore.cacheScope(cfg))
            }
        }
        // Last list from disk: the tab shows at once while the server rescans.
        if let resolvedCache = effectiveDiskCacheURL,
           let data = try? Data(contentsOf: resolvedCache),
           let env = try? AXJSON.decoder.decode(ViewEnvelope<DevStudioList>.self, from: data) {
            let list = env.data
            hosts = list.hosts; models = list.models; repos = list.repos; sessions = list.sessions; total = list.total ?? list.sessions.count
            projects = list.projects ?? []
            counts = list.counts ?? [:]; loadedOnce = !list.sessions.isEmpty
        }
        loadScopedAnnotationsFromDisk()
    }

    public static var cacheURL: URL {
        cacheURL(for: "default")
    }

    public static func cacheURL(for scope: String) -> URL {
        let safe = scope.isEmpty ? "default" : scope
        return (FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first ?? URL(fileURLWithPath: NSTemporaryDirectory()))
            .appending(path: "ax-studio-dev-list-\(safe).json")
    }

    public static var defaultAnnotationsURL: URL {
        defaultAnnotationsURL(for: "default")
    }

    public static func defaultAnnotationsURL(for scope: String) -> URL {
        let fm = FileManager.default
        let appSupport = fm.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? fm.urls(for: .cachesDirectory, in: .userDomainMask).first
            ?? URL(fileURLWithPath: NSTemporaryDirectory())
        let bundleDir = Bundle.main.bundleIdentifier ?? "dev.axstudio.app"
        let dir = appSupport.appending(path: bundleDir, directoryHint: .isDirectory)
        try? fm.createDirectory(at: dir, withIntermediateDirectories: true)
        let safe = scope.isEmpty ? "default" : scope
        return dir.appending(path: "ax-studio-diff-annotations-\(safe).json")
    }

    var effectiveDiskCacheURL: URL? {
        if usesScopedListCache {
            guard let cfg = client()?.config else { return nil }
            return Self.cacheURL(for: AppStore.cacheScope(cfg))
        }
        return customDiskCacheURL
    }

    var effectiveAnnotationsURL: URL? {
        if usesScopedAnnotations {
            guard let cfg = client()?.config else { return nil }
            return Self.defaultAnnotationsURL(for: AppStore.cacheScope(cfg))
        }
        return customAnnotationsStoreURL
    }

    private func loadScopedAnnotationsFromDisk() {
        if let url = effectiveAnnotationsURL,
           let adata = try? Data(contentsOf: url),
           let saved = try? AXJSON.decoder.decode([String: [DiffAnnotation]].self, from: adata) {
            diffAnnotations = saved
        }
    }

    func persistAnnotations() {
        guard var url = effectiveAnnotationsURL else { return }
        // Use AXJSON.encoder (ISO8601 dates) so round-trip decoding with AXJSON.decoder preserves createdAt accurately.
        if let data = try? AXJSON.encoder.encode(diffAnnotations) {
            try? FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
            try? data.write(to: url, options: .atomic)
            var values = URLResourceValues()
            values.isExcludedFromBackup = true
            try? url.setResourceValues(values)
        }
    }

    // MARK: - LRU Cache Helpers

    private func touchDetailCache(_ id: String) {
        detailsOrder.removeAll { $0 == id }
        detailsOrder.append(id)
        while details.count > Self.maxCachedDetails {
            guard let victim = detailsOrder.first(where: { !openedOrder.contains($0) && sessionStreams[$0] == nil && $0 != id }) else { break }
            detailsOrder.removeAll { $0 == victim }
            details.removeValue(forKey: victim)
        }
    }

    private func cacheDiff(_ diff: DevDiff, for id: String) {
        diffs[id] = diff
        diffsOrder.removeAll { $0 == id }
        diffsOrder.append(id)
        while diffsOrder.count > Self.maxCachedDiffs {
            let victim = diffsOrder.removeFirst()
            diffs.removeValue(forKey: victim)
        }
    }

    private func cachePRs(_ list: [DevPR], for id: String) {
        prs[id] = list
        prsOrder.removeAll { $0 == id }
        prsOrder.append(id)
        while prsOrder.count > Self.maxCachedPRs {
            let victim = prsOrder.removeFirst()
            prs.removeValue(forKey: victim)
        }
    }

    private func cacheIssues(_ list: DevIssueList, for key: String) {
        issuesByKey[key] = list
        issuesOrder.removeAll { $0 == key }
        issuesOrder.append(key)
        while issuesOrder.count > Self.maxCachedIssueLists {
            let victim = issuesOrder.removeFirst()
            issuesByKey.removeValue(forKey: victim)
            issuesErrors.removeValue(forKey: victim)
        }
    }

    private func cacheFanoutCompare(_ cmp: DevFanoutCompare, for id: String) {
        fanoutCompares[id] = cmp
        fanoutComparesOrder.removeAll { $0 == id }
        fanoutComparesOrder.append(id)
        while fanoutComparesOrder.count > Self.maxCachedFanoutCompares {
            let victim = fanoutComparesOrder.removeFirst()
            fanoutCompares.removeValue(forKey: victim)
            fanoutCompareErrors.removeValue(forKey: victim)
        }
    }

    public var isV2: Bool { loadedOnce && hosts.count > 0 && sessions.contains { $0.participants.count > 0 } }
    public var running: [DevSession] { sessions.filter { $0.isActivelyBusy() && !org.isArchived($0.id) } }
    /// Sessions whose agent waits for the owner (a permission or a sub-session proposal), latest first.
    public var waiting: [DevSession] { sessions.filter { $0.waiting != nil && !org.isArchived($0.id) }.sorted { $0.updatedAt > $1.updatedAt } }
    /// Server-provided attention queue (excluding archived sessions), or synthesized locally on older servers.
    public var effectiveAttention: DevAttentionSnapshot {
        let archived = Set(org.archived)
        if let attention { return attention.excludingArchived(archived) }
        return DevAttentionSnapshot.synthesize(from: sessions.filter { !archived.contains($0.id) })
    }
    /// Number of active items needing the owner across all hosts.
    public var attentionCount: Int { effectiveAttention.counts.total }

    /// All currently open `ask_owner` questions across non-archived sessions (server `?asks=1` merged with live summaries & old-server fallback).
    /// Memoized and indexed by session id so list row rendering stays O(1) per row.
    public var effectiveOpenAsks: [DevOwnerAsk] {
        effectiveOpenAsksIndex.all
    }

    private var effectiveOpenAsksIndex: EffectiveOpenAsksIndex {
        _ = openAsksRevision
        if let cached = cachedOpenAsksIndex { return cached }
        let built = buildEffectiveOpenAsksIndex()
        cachedOpenAsksIndex = built
        return built
    }

    private func buildEffectiveOpenAsksIndex() -> EffectiveOpenAsksIndex {
        let archived = Set(org.archived)
        var byId: [String: DevOwnerAsk] = [:]
        var settledIds = Set<String>()

        for (_, list) in sessionAsks {
            for a in list where !a.isPending { settledIds.insert(a.id) }
        }
        for (_, d) in details {
            for a in d.ownerAsks ?? [] where !a.isPending { settledIds.insert(a.id) }
            for t in d.turns ?? [] {
                for a in t.ownerAsks ?? [] where !a.isPending { settledIds.insert(a.id) }
            }
        }
        let openIds = Set(openAsks.lazy.filter(\.isPending).map(\.id))
        // A local `expired` mark never hides an ask the server (or a live event) lists as open again.
        settledIds.subtract(locallyExpiredAskIds.intersection(openIds))

        /// Once `?asks=1` is authoritative for an ask's host, cached copies (details, summaries) only enrich asks
        /// still present in `openAsks` and never resurrect ones the server dropped.
        func admissible(_ a: DevOwnerAsk) -> Bool {
            openIds.contains(a.id) || !asksAuthoritative(for: askHost(a))
        }

        func insert(_ raw: DevOwnerAsk) {
            guard raw.isPending, !settledIds.contains(raw.id) else { return }
            if let sid = raw.sessionId, archived.contains(sid) { return }
            if let pid = raw.parentSessionId, archived.contains(pid), raw.sessionId == nil { return }
            if let hf = hostFilter, let h = raw.host, !h.isEmpty, h != hf { return }
            if let existing = byId[raw.id] {
                byId[raw.id] = Self.preferRicherAsk(existing, raw)
            } else {
                byId[raw.id] = raw
            }
        }

        for a in openAsks { insert(a) }

        for s in sessions where !archived.contains(s.id) {
            if let latest = s.latestAsk, latest.isPending {
                var enriched = latest
                if enriched.sessionId == nil { enriched.sessionId = s.id }
                if enriched.host == nil { enriched.host = s.host }
                if enriched.askerTitle == nil && enriched.sessionId == s.id { enriched.askerTitle = s.title }
                if enriched.parentSessionId == s.id && enriched.parentTitle == nil { enriched.parentTitle = s.title }
                if admissible(enriched) { insert(enriched) }
            } else if !asksAuthoritative(for: s.host), let w = s.waiting, w.isOwnerAsk, !w.id.isEmpty, byId[w.id] == nil,
                      !locallyExpiredAskIds.contains(w.id) {
                if let loaded = details[s.id]?.turns?.lazy.compactMap({ $0.ownerAsks?.first(where: { $0.id == w.id }) }).first {
                    var enriched = loaded
                    if enriched.sessionId == nil { enriched.sessionId = s.id }
                    if enriched.host == nil { enriched.host = s.host }
                    if enriched.askerTitle == nil { enriched.askerTitle = s.title }
                    insert(enriched)
                } else {
                    insert(DevOwnerAsk(
                        id: w.id,
                        question: w.title,
                        allowText: true,
                        urgent: false,
                        state: "pending",
                        sessionId: s.id,
                        askerTitle: s.title,
                        host: s.host,
                        at: w.since ?? s.updatedAt
                    ))
                }
            }
        }

        for (sid, d) in details where !archived.contains(sid) {
            for a in d.ownerAsks ?? [] where a.isPending {
                var enriched = a
                if enriched.sessionId == nil { enriched.sessionId = sid }
                if enriched.host == nil { enriched.host = d.host }
                if enriched.askerTitle == nil && enriched.sessionId == sid { enriched.askerTitle = d.title }
                if admissible(enriched) { insert(enriched) }
            }
            for t in d.turns ?? [] {
                for a in t.ownerAsks ?? [] where a.isPending {
                    var enriched = a
                    if enriched.sessionId == nil { enriched.sessionId = sid }
                    if enriched.host == nil { enriched.host = d.host }
                    if enriched.askerTitle == nil && enriched.sessionId == sid { enriched.askerTitle = d.title }
                    if admissible(enriched) { insert(enriched) }
                }
            }
        }

        let sorted = byId.values.sorted { a, b in
            let ua = a.urgent == true ? 0 : 1
            let ub = b.urgent == true ? 0 : 1
            if ua != ub { return ua < ub }
            let ta = a.at ?? .distantPast
            let tb = b.at ?? .distantPast
            if ta != tb { return ta > tb }
            return a.id < b.id
        }

        var bySession: [String: [DevOwnerAsk]] = [:]
        for ask in sorted {
            if let sid = ask.sessionId, !sid.isEmpty {
                bySession[sid, default: []].append(ask)
            }
            if let pid = ask.parentSessionId, !pid.isEmpty, pid != ask.sessionId {
                bySession[pid, default: []].append(ask)
            }
        }

        var rawBySession: [String: [DevOwnerAsk]] = [:]
        var rawSeenPerSession: [String: Set<String>] = [:]
        for ask in openAsks where ask.isPending {
            if let sid = ask.sessionId, !sid.isEmpty {
                if rawSeenPerSession[sid, default: []].insert(ask.id).inserted {
                    rawBySession[sid, default: []].append(ask)
                }
            }
            if let pid = ask.parentSessionId, !pid.isEmpty, pid != ask.sessionId {
                if rawSeenPerSession[pid, default: []].insert(ask.id).inserted {
                    rawBySession[pid, default: []].append(ask)
                }
            }
        }

        return EffectiveOpenAsksIndex(all: sorted, bySession: bySession, rawBySession: rawBySession)
    }

    /// Open questions attributed to `sessionId` (either asked directly or routed from a child session).
    public func openAsks(for sessionId: String) -> [DevOwnerAsk] {
        effectiveOpenAsksIndex.bySession[sessionId] ?? []
    }

    /// Count of open questions for a session row (including routed child asks).
    public func openAskCount(for s: DevSession) -> Int {
        let effective = openAsks(for: s.id).count
        // The `?asks=1` list is authoritative for this host: ignore possibly stale summary counts/latestAsk/waiting.
        if asksAuthoritative(for: s.host) { return max(effective, rawOpenAsks(for: s.id).count) }
        return max(s.openAskCount, effective)
    }

    /// Latest open question for a session row, with full metadata when available.
    public func latestOpenAsk(for s: DevSession) -> DevOwnerAsk? {
        if let first = openAsks(for: s.id).first { return first }
        if asksAuthoritative(for: s.host) { return rawOpenAsks(for: s.id).first }
        if let latest = s.latestAsk, latest.isPending { return latest }
        if let w = s.waiting, w.isOwnerAsk {
            return DevOwnerAsk(id: w.id, question: w.title, sessionId: s.id, askerTitle: s.title, host: s.host, at: w.since ?? s.updatedAt)
        }
        return nil
    }

    /// Pending entries of the raw `openAsks` list attributed to `sessionId` (ignores archive/host filters).
    private func rawOpenAsks(for sessionId: String) -> [DevOwnerAsk] {
        effectiveOpenAsksIndex.rawBySession[sessionId] ?? []
    }

    /// Best-effort host of an ask: explicit `host`, then the asking/parent session's host, then the global `<host>/<id>` prefix.
    func askHost(_ a: DevOwnerAsk) -> String? {
        if let h = a.host, !h.isEmpty { return h }
        for sid in [a.sessionId, a.parentSessionId].compactMap({ $0 }) where !sid.isEmpty {
            if let h = session(sid)?.host, !h.isEmpty { return h }
            if let slash = sid.firstIndex(of: "/"), slash != sid.startIndex { return String(sid[..<slash]) }
        }
        return nil
    }

    /// True when the last successful `?asks=1` load covered `host` and the host is not offline
    /// (the hub silently returns `[]` for offline/erroring hosts, so their cached asks are not reconciled).
    func asksAuthoritative(for host: String?) -> Bool {
        guard asksLoadedFromServer else { return false }
        guard let host, !host.isEmpty else { return asksLoadedAllHosts }
        if hosts.contains(where: { $0.id == host && !$0.online }) { return false }
        return asksLoadedAllHosts || asksLoadedHosts.contains(host)
    }

    /// Asks relevant to `sessionId` that are NOT already rendered inside its loaded `turns`
    /// (e.g., child asks routed to a coordinator session, persisted asks from older turns, and recently answered routed asks).
    public func extraAsks(for sessionId: String) -> [DevOwnerAsk] {
        let inTurns = Set((details[sessionId]?.turns ?? []).flatMap { ($0.ownerAsks ?? []).map(\.id) })
        var byId: [String: DevOwnerAsk] = [:]
        func merge(_ raw: DevOwnerAsk) {
            guard !inTurns.contains(raw.id) else { return }
            var ask = raw
            if ask.isPending && locallyExpiredAskIds.contains(ask.id) { ask.state = "expired" }
            if let existing = byId[ask.id] {
                byId[ask.id] = Self.preferRicherAsk(existing, ask)
            } else {
                byId[ask.id] = ask
            }
        }
        for a in sessionAsks[sessionId] ?? [] { merge(a) }
        for a in details[sessionId]?.ownerAsks ?? [] { merge(a) }
        for a in openAsks(for: sessionId) { merge(a) }
        if let latest = session(sessionId)?.latestAsk, latest.isPending {
            var enriched = latest
            if enriched.sessionId == nil { enriched.sessionId = sessionId }
            if enriched.host == nil { enriched.host = session(sessionId)?.host }
            if openAsks.contains(where: { $0.id == latest.id }) || !asksAuthoritative(for: askHost(enriched)) { merge(latest) }
        }
        return byId.values.sorted { a, b in
            let ta = a.at ?? .distantPast
            let tb = b.at ?? .distantPast
            if ta != tb { return ta < tb }
            return a.id < b.id
        }
    }

    /// Picks the more complete/authoritative copy of the same `DevOwnerAsk` (settled beats pending; richer fields win).
    private static func preferRicherAsk(_ a: DevOwnerAsk, _ b: DevOwnerAsk) -> DevOwnerAsk {
        let primary: DevOwnerAsk
        let secondary: DevOwnerAsk
        if a.isPending != b.isPending {
            primary = a.isPending ? b : a
            secondary = a.isPending ? a : b
        } else {
            let scoreA = (a.options?.count ?? 0) + (a.askerTitle != nil ? 2 : 0) + (a.parentSessionId != nil ? 2 : 0) + (a.resolvedAnswer != nil ? 3 : 0)
            let scoreB = (b.options?.count ?? 0) + (b.askerTitle != nil ? 2 : 0) + (b.parentSessionId != nil ? 2 : 0) + (b.resolvedAnswer != nil ? 3 : 0)
            primary = scoreB >= scoreA ? b : a
            secondary = scoreB >= scoreA ? a : b
        }
        var out = primary
        if out.options == nil || out.options?.isEmpty == true { out.options = secondary.options }
        if out.allowText == nil { out.allowText = secondary.allowText }
        if out.urgent == nil { out.urgent = secondary.urgent }
        if out.answer == nil { out.answer = secondary.answer }
        if out.choice == nil { out.choice = secondary.choice }
        if out.sessionId == nil { out.sessionId = secondary.sessionId }
        if out.askerTitle == nil { out.askerTitle = secondary.askerTitle }
        if out.parentSessionId == nil { out.parentSessionId = secondary.parentSessionId }
        if out.parentTitle == nil { out.parentTitle = secondary.parentTitle }
        if out.host == nil { out.host = secondary.host }
        if out.model == nil { out.model = secondary.model }
        if out.at == nil { out.at = secondary.at }
        if out.answeredAt == nil { out.answeredAt = secondary.answeredAt }
        if out.expiresAt == nil { out.expiresAt = secondary.expiresAt }
        return out
    }
    /// Fleet-wide status rollup across all hosts and non-archived sessions.
    public func fleetStats(now: Date = .now) -> DevFleetStats {
        DevFleetStats.compute(hosts: hosts, sessions: sessions, attention: attention, archived: Set(org.archived), now: now)
    }
    /// Coordinator → worker groups for the orchestration tree view.
    public var orchestrationGroups: [DevOrchestrationGroup] {
        DevOrchestrationGroup.build(from: sessions, archived: Set(org.archived))
    }
    /// Today's token total (strictly prefers daily `views/usage?period=day` or the 7d snapshot's `todayWindow`, never falling back to a 7d cumulative total).
    public var todayTokens: Double {
        dailyUsageSnapshot?.todayWindow?.totalTokens
            ?? dailyUsageSnapshot?.totalTokens
            ?? usageSnapshot?.todayWindow?.totalTokens
            ?? 0
    }
    /// Combined live rate-limit & usage snapshot for Mac menu bar / status bar and iOS header / Live Activity.
    /// Prefers whichever of `dailyUsageSnapshot` (60s poll) and `usageSnapshot` (180s poll) was fetched more recently.
    public func usageStatusBar(now: Date = .now) -> UsageStatusBarSnapshot {
        let freshestReport: UsageReport? = {
            if let daily = dailyUsageSnapshot, usageSnapshot == nil || lastUsageChipsFetchAt > lastUsageSnapshotFetchedAt {
                return daily
            }
            return usageSnapshot ?? dailyUsageSnapshot
        }()
        return UsageStatusBarSnapshot.build(report: freshestReport, liveReadings: liveRateLimits, now: now)
    }
    /// Per-provider usage chips & account roster snapshot (merges `views/usage?period=day`, 7d fallback, and live SSE rate limits).
    public func usageChipsSnapshot(
        fallbackReport: UsageReport? = nil,
        isOnline: Bool = true,
        now: Date = .now
    ) -> UsageChipsSnapshot {
        UsageChipsSnapshot.build(
            dailyReport: dailyUsageSnapshot,
            fallbackReport: fallbackReport ?? usageSnapshot,
            liveReadings: liveRateLimits,
            updatedAt: usageUpdatedAt,
            isOnline: isOnline,
            hasRefreshError: usageRefreshError != nil,
            now: now
        )
    }
    /// Usage badge data for one session (from unified telemetry, or summed from loaded turns).
    public func usageForSession(_ id: String) -> (tokens: Double, inputTokens: Double, estKrw: Double, cacheRead: Double, turns: Int)? {
        if let row = sessionUsage[id], row.totalTokens > 0 || row.estKrw > 0 {
            return (row.totalTokens, row.inputTokens, row.estKrw, row.cacheReadTokens, row.turns)
        }
        if let loaded = details[id]?.loadedUsageTotals {
            return (Double(loaded.input + loaded.output), Double(loaded.input), loaded.estKrw > 0 ? loaded.estKrw : loaded.costUsd * 1400, Double(loaded.cacheRead), loaded.turnsWithUsage)
        }
        return nil
    }

    public func model(_ id: String) -> DevModel? { models.first { $0.id == id } }
    public func host(_ id: String) -> DevHost? { hosts.first { $0.id == id } }
    /// Bumped each time the owner sends from this app, per session: the chat scrolls to the new message once.
    public var sentNonce: [String: Int] = [:]

    public func session(_ id: String) -> DevSession? { details[id] ?? sessions.first { $0.id == id } }
    public func children(of id: String) -> [DevSession] { sessions.filter { $0.parentId == id }.sorted { $0.updatedAt > $1.updatedAt } }

    /// All the work under a coordinator: its last orchestration run plus every child session it started on its own
    /// (worker_send / single sub-sessions are not in the run, so a finished run alone read "2/2 done" while ten children still worked).
    public func workProgress(of s: DevSession, now: Date = .now) -> DevWorkProgress? {
        let kids = sessions.filter { $0.parentId == s.id && $0.id != s.id && !org.isArchived($0.id) }
        let run = s.orchestration
        let inRun = Set(run?.tasks.compactMap(\.normalizedWorkerSessionId) ?? [])
        // An old payload without tasks can't say which children belong to the run: keep the run's own numbers only.
        let extra = run.map { $0.tasks.isEmpty } == true ? [] : kids.filter { !inRun.contains($0.id) }
        guard run != nil || !extra.isEmpty else { return nil }
        let phases = extra.map { $0.phase(now: now) }
        return DevWorkProgress(
            done: (run?.done ?? 0) + zip(extra, phases).filter { $1 == .idle && $0.resumable != true }.count,
            total: (run?.total ?? 0) + extra.count,
            busy: (run?.isRunning ?? false) || phases.contains { $0 != .idle && $0 != .failed },
            failed: (run?.failed ?? 0) > 0 || phases.contains(.failed))
    }

    // MARK: list

    public func reload() async {
        guard let client = client() else { return }
        reloadGen += 1
        listRequestGen += 1
        let gen = reloadGen
        loading = true
        defer { if gen == reloadGen { loading = false } }
        let q = listQuery(cursor: nil)
        do {
            let (data, list) = try await fetchList(client, q)
            guard gen == reloadGen else { return } // a newer reload (filter change, foreground) owns the list now
            listFiltered = q["q"] != nil || q["source"] != nil || q["host"] != nil
            apply(list, append: false, keepLoaded: q == shownQuery)
            shownQuery = q
            if let cacheURL = effectiveDiskCacheURL, query.isEmpty && sourceFilter == nil && hostFilter == nil && !showHidden {
                try? data.write(to: cacheURL, options: .atomic)
            }
            error = nil
            loadedOnce = true
            if listStream == nil { startListStream() }
            if usageRefreshTask == nil { usageRefreshTask = Task { [weak self] in await self?.runUsageRefreshLoop() } }
        } catch is CancellationError {
        } catch {
            if gen == reloadGen { self.error = error.localizedDescription }
        }
    }

    public func loadMore() async {
        guard let client = client(), let cursor = nextCursor, !loading, !loadingMore else { return }
        loadingMore = true
        defer { loadingMore = false }
        let gen = reloadGen
        if let list: DevStudioList = try? await client.view("devstudio", query: listQuery(cursor: cursor)), gen == reloadGen { apply(list, append: true) }
    }

    /// The list view's raw HTTP bytes (kept for the disk cache) and its decoded form in a single JSON decode pass.
    func fetchList(_ client: APIClient, _ q: [String: String]) async throws -> (Data, DevStudioList) {
        let req = client.request(client.url("views/devstudio", query: q))
        let (data, response) = try await client.perform(req)
        try client.check(response, data)
        do {
            let env = try AXJSON.decoder.decode(ViewEnvelope<DevStudioList>.self, from: data)
            return (data, env.data)
        } catch {
            throw APIError.decoding(String(describing: error))
        }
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

    /// Clears residual `statusNote` on non-active sessions so stopped/idle sessions never show a stale live banner.
    private func normalizedSession(_ s: DevSession) -> DevSession {
        guard !s.isRunning, s.statusNote != nil else { return s }
        var copy = s
        copy.statusNote = nil
        return copy
    }

    /// `keepLoaded`: a refresh of the same list keeps the pages already loaded below the first one.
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
            // keep the old cursor too: it still points past the pages we keep
            let fresh = Set(normalized.map(\.id))
            sessions = normalized + sessions.filter { !fresh.contains($0.id) }
        } else {
            sessions = normalized
            nextCursor = list.nextCursor
        }
        total = list.total ?? sessions.count
        if let c = list.counts, !append { counts = c }
        // an open session shows the list's newer state too (status, what it waits on, how it ended)
        for s in normalized where details[s.id] != nil { mergeSummary(s, full: false) }
        publish()
    }

    /// Takes a session's summary fields into its loaded detail, keeping the detail's turns, paging and subagents.
    /// `full`: the summary came from the detail view (it always says how the session ended); list rows may leave that out.
    func mergeSummary(_ s: DevSession, full: Bool) {
        summaryRequests[s.id] = nil
        guard var d = details[s.id] else { return }
        let prevUpdatedAt = d.updatedAt
        let isFresh = full || s.updatedAt >= prevUpdatedAt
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
            d.status = s.status
            d.turnCount = max(d.turnCount, s.turnCount)
            if !s.lastLine.isEmpty { d.lastLine = s.lastLine }
            d.unreadMessages = s.unreadMessages
            d.waiting = s.waiting
            d.openAsks = s.openAsks
            d.latestAsk = s.latestAsk
            if let oa = s.ownerAsks { d.ownerAsks = oa }
            if full || s.projectId != nil { d.projectId = s.projectId }
            d.projectMain = s.projectMain
            if full || s.clearedAt != nil { d.clearedAt = s.clearedAt }
            if full || s.queue != nil || !s.isBusy { d.queue = s.queue }
            d.backgroundTasks = s.backgroundTasks
            d.resumable = s.resumable
            d.usageLimit = s.usageLimit
            d.orchestration = s.orchestration
            if full || s.fanout != nil { d.fanout = s.fanout }
            if full || s.fanoutId != nil { d.fanoutId = s.fanoutId }
            if full || s.issueRef != nil { d.issueRef = s.issueRef }
            if s.status == "running" || s.status == "reviewing" {
                if let note = s.statusNote { d.statusNote = note }
            } else {
                d.statusNote = nil
            }
            if let p = s.plugins { d.plugins = p }
            if full || s.lastTurnStatus != nil { d.lastTurnStatus = s.lastTurnStatus }
            if s.updatedAt > d.updatedAt { d.updatedAt = s.updatedAt }
            if let c = s.collab { d.collab = c }
        }
        details[s.id] = d
        reapplyLocalAskExpiry(s.id)
        // Only finalize running turns when the summary is authoritative (`full`) or at least as fresh as loaded detail.
        if !s.isBusy && isFresh {
            reconcileTerminalStatus(s.id, status: s.status)
        }
    }

    /// Finalizes stale `running` turns/tools inside a session that is now idle or errored (prevents stuck "생각하는 중…").
    func reconcileTerminalStatus(_ id: String, status: String) {
        guard status != "running" && status != "reviewing",
              details[id]?.collab?.isRunning != true,
              var turns = details[id]?.turns else { return }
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

    /// The open session's current summary (after a reconnect: the server may have restarted and changed it).
    /// Returns the server's latest `streamSeq` so the caller can detect sequence resets.
    @discardableResult
    func refreshSummary(_ id: String) async -> Int? {
        guard let client = client() else { return nil }
        let connGen = connectionGen
        let request = UUID()
        summaryRequests[id] = request
        defer { if summaryRequests[id] == request { summaryRequests[id] = nil } }
        guard let d: DevSessionDetail = try? await client.view("devstudio", query: ["session": id, "limit": "1"]),
              !Task.isCancelled, connGen == connectionGen, summaryRequests[id] == request,
              let s = d.session else { return nil }
        mergeSummary(s, full: true)
        if let i = sessions.firstIndex(where: { $0.id == id }) {
            var row = sessions[i]
            row.status = s.status
            row.waiting = s.waiting
            row.openAsks = s.openAsks
            row.latestAsk = s.latestAsk
            row.projectId = s.projectId
            row.projectMain = s.projectMain
            row.backgroundTasks = s.backgroundTasks
            row.resumable = s.resumable
            row.usageLimit = s.usageLimit
            row.orchestration = s.orchestration
            row.statusNote = (s.status == "running" || s.status == "reviewing") ? s.statusNote : nil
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

    @ObservationIgnored var listRetryDelay: Duration = .seconds(1)
    @ObservationIgnored var sessionRetryDelay: Duration = .seconds(1)
    @ObservationIgnored var v1PollDelay: Duration? = nil

    private static func jitteredDelay(_ delay: Duration) -> Duration {
        let secs = Double(delay.components.seconds) + Double(delay.components.attoseconds) / 1e18
        guard secs > 0 else { return delay }
        return .seconds(secs * Double.random(in: 0.8...1.2))
    }

    private static func doubledDelay(_ delay: Duration, cap: Duration) -> Duration {
        let secs = Double(delay.components.seconds) + Double(delay.components.attoseconds) / 1e18
        let capSecs = Double(cap.components.seconds) + Double(cap.components.attoseconds) / 1e18
        return .seconds(min(secs * 2, capSecs))
    }

    private func startListStream() {
        listStream?.cancel()
        let taskId = UUID()
        listStreamId = taskId
        listStream = Task { [weak self] in await self?.runListStream(id: taskId) }
    }

    func stopListStream() {
        listStreamId = nil
        listStream?.cancel()
        listStream = nil
        usageRefreshTask?.cancel()
        usageRefreshTask = nil
    }

    /// True while the background list SSE stream task is armed (exposed for tests).
    var isListStreamRunning: Bool { listStream != nil }

    /// Cancels all live SSE streams & background polling tasks, invalidates in-flight loads, and clears server-scoped state.
    /// Call on unpair or server switch so old-server streams and snapshots never leak into a new session.
    public func disconnect(purgeDiskCaches: Bool = false) {
        let diskCacheToPurge = purgeDiskCaches ? effectiveDiskCacheURL : nil
        let orgCacheToPurge = purgeDiskCaches ? effectiveOrgCacheURL : nil
        let annotationsToPurge = purgeDiskCaches ? effectiveAnnotationsURL : nil

        stopListStream()
        for id in Array(sessionStreams.keys) {
            stopFollowing(id)
        }
        connectionGen += 1
        reloadGen += 1
        listRequestGen += 1
        attentionGen += 1
        asksGen += 1
        reconnectGen += 1
        fanoutsGen += 1
        openLoadGen = [:]
        fanoutCompareGen = [:]
        issuesLoadGen = [:]
        diffLoadGen = [:]
        prLoadGen = [:]
        summaryRequests = [:]
        orgSerialTask = nil
        orgSaving = 0
        orgVersion += 1
        resyncingSessionIds = []
        lastSessionResyncAt = [:]

        hosts = []
        models = []
        repos = []
        projects = []
        sessions = []
        nextCursor = nil
        total = 0
        counts = [:]
        loading = false
        loadedOnce = false
        listFiltered = false
        error = nil
        openFailed = [:]
        lastAskError = nil
        details = [:]
        prs = [:]
        diffs = [:]
        preview = nil
        diffAnnotations = [:]
        fanouts = []
        fanoutCompares = [:]
        fanoutCompareErrors = [:]
        issuesByKey = [:]
        issuesErrors = [:]
        org = DevOrg()
        attention = nil
        openAsks = []
        sessionAsks = [:]
        asksLoadedFromServer = false
        asksLoadedAllHosts = false
        asksLoadedHosts = []
        askLiveTouched = [:]
        locallyExpiredAskIds = []
        loadingMore = false
        loadingEarlierIds = []
        shownQuery = nil
        openedOrder = []
        lastEventIds = [:]
        pendingInjections = [:]
        composerDraftText = [:]
        composerDraftFiles = [:]
        composerDraftSelection = [:]
        draftTextOrder = []
        draftFilesOrder = []
        draftSelectionOrder = []
        detailsOrder = []
        diffsOrder = []
        prsOrder = []
        issuesOrder = []
        fanoutComparesOrder = []
        answeringAskIds = []
        pingingHosts = false
        lastPingAt = .distantPast
        resumeActiveWaiters()
        resetUsageChipsState()

        if purgeDiskCaches {
            let fm = FileManager.default
            if let u = diskCacheToPurge { try? fm.removeItem(at: u) }
            if let u = orgCacheToPurge { try? fm.removeItem(at: u) }
            if let u = annotationsToPurge { try? fm.removeItem(at: u) }
            if usesScopedListCache {
                DevWorkspaceLayoutStore.shared.clearCurrentScope()
            }
        }
    }

    private func resumeActiveWaiters() {
        let waiters = Array(activeWaiters.values)
        activeWaiters.removeAll()
        for w in waiters { w.resume() }
    }

    private func waitUntilAppActive() async {
        while !isAppActive && !Task.isCancelled {
            let waiterId = UUID()
            await withTaskCancellationHandler {
                await withCheckedContinuation { (cont: CheckedContinuation<Void, Never>) in
                    if isAppActive || Task.isCancelled {
                        cont.resume()
                    } else {
                        activeWaiters[waiterId] = cont
                    }
                }
            } onCancel: {
                Task { @MainActor [weak self] in
                    self?.activeWaiters.removeValue(forKey: waiterId)?.resume()
                }
            }
        }
    }

    /// True while the background 180s usage refresh task is armed (exposed for tests).
    var isUsageRefreshRunning: Bool { usageRefreshTask != nil }

    /// Lightweight update for Live Activity only (skips SharedSnapshot/WidgetKit reloads on usage/rate-limit ticks).
    func notifyLiveActivity() {
        onSessionsChanged?(sessions)
    }

    private func runListStream(id taskId: UUID) async {
        defer {
            if listStreamId == taskId {
                listStream = nil
                listStreamId = nil
            }
        }
        var reconnected = false
        var baseDelay = listRetryDelay
        let maxDelay = max(baseDelay, .seconds(30))
        var delay = baseDelay
        while !Task.isCancelled {
            if !isAppActive {
                await waitUntilAppActive()
                if Task.isCancelled { return }
            }
            guard let client = client() else { return }
            if reconnected {
                await reloadQuietly()
                await loadAttention(host: hostFilter)
                await loadOpenAsks(host: hostFilter)
            }
            do {
                for try await m in SSE.stream(client.request(client.url("dev/stream")), session: client.session, baseURL: client.config.baseURL, announceOpen: true) {
                    if let retryMs = m.retry {
                        baseDelay = .seconds(min(60, max(0.1, Double(retryMs) / 1000.0)))
                    }
                    if m.event == SSE.openEvent {
                        delay = baseDelay
                        continue
                    }
                    guard let ev = DevStreamEvent.parse(m) else { continue }
                    switch ev {
                    case .session(let s):
                        let wasBusy = sessions.first(where: { $0.id == s.id })?.isActivelyBusy() ?? false
                        upsert(s)
                        if wasBusy && !s.isActivelyBusy() && (s.status == "idle" || s.status == "done" || s.status == "error") {
                            onSessionDone?(s)
                        }
                    case .status(let id, let st):
                        summaryRequests[id] = nil
                        let active = (st == "running" || st == "reviewing")
                        var finishedSession: DevSession?
                        if let i = sessions.firstIndex(where: { $0.id == id }) {
                            let wasBusy = sessions[i].isActivelyBusy()
                            sessions[i].status = st
                            if !active { sessions[i].statusNote = nil }
                            if wasBusy && !active && (st == "idle" || st == "done" || st == "error") {
                                finishedSession = sessions[i]
                            }
                            publish()
                        }
                        details[id]?.status = st
                        reconcileTerminalStatus(id, status: st)
                        if !active { details[id]?.statusNote = nil }
                        if let finishedSession { onSessionDone?(finishedSession) }
                    case .collab(let id, let c):
                        summaryRequests[id] = nil
                        if let i = sessions.firstIndex(where: { $0.id == id }) { sessions[i].collab = c; publish() }
                        details[id]?.collab = c
                    case .queue(let id, let q): setQueue(id, q)
                    case .rateLimit(let reading): applyLiveRateLimit(reading)
                    default: break
                    }
                }
            } catch APIError.unauthorized {
                return
            } catch is CancellationError {
                return
            } catch APIError.locked(let retryAfter) {
                if Task.isCancelled { return }
                reconnected = true
                try? await Task.sleep(for: .seconds(Double(max(1, retryAfter))))
                continue
            } catch APIError.rateLimited {
                if Task.isCancelled { return }
                reconnected = true
                delay = max(Self.doubledDelay(delay, cap: .seconds(60)), .seconds(5))
                try? await Task.sleep(for: Self.jitteredDelay(delay))
                continue
            } catch APIError.notFound {
                // v1 server: no stream. Poll the list while something runs (without flipping `reconnected`, which would double-reload and hit v2 attention).
                if !isAppActive {
                    await waitUntilAppActive()
                    if Task.isCancelled { return }
                }
                try? await Task.sleep(for: v1PollDelay ?? .seconds(running.isEmpty ? 30 : 4))
                guard !Task.isCancelled else { return }
                if isAppActive {
                    await reloadQuietly()
                }
                continue
            } catch {}
            if Task.isCancelled { return }
            reconnected = true
            try? await Task.sleep(for: Self.jitteredDelay(delay))
            delay = Self.doubledDelay(delay, cap: maxDelay)
        }
    }

    func reloadQuietly() async {
        // A foreground reload owns the list until it finishes. Quiet refreshes can overlap
        // (SSE reconnect, actions, polling); only the newest request may publish its result.
        guard !loading, let client = client() else { return }
        listRequestGen += 1
        let gen = listRequestGen
        let q = listQuery(cursor: nil)
        guard let list: DevStudioList = try? await client.view("devstudio", query: q),
              gen == listRequestGen, q == listQuery(cursor: nil) else { return }
        listFiltered = q["q"] != nil || q["source"] != nil || q["host"] != nil
        apply(list, append: false, keepLoaded: q == shownQuery)
        shownQuery = q
        loadedOnce = true
    }

    /// True if `s` belongs in the currently displayed list under active host/source/query filters.
    func matchesActiveFilters(_ s: DevSession) -> Bool {
        if let h = hostFilter, s.host != h { return false }
        if let src = sourceFilter, s.source != src { return false }
        let q = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if !q.isEmpty {
            let hit = s.title.lowercased().contains(q) || s.repoName.lowercased().contains(q)
                || s.lastLine.lowercased().contains(q) || (s.branch ?? "").lowercased().contains(q)
            if !hit { return false }
        }
        return true
    }

    func upsert(_ s: DevSession) {
        var clean = s
        if clean.status != "running" && clean.status != "reviewing" { clean.statusNote = nil }
        let prev = sessions.first(where: { $0.id == clean.id })
        if let i = sessions.firstIndex(where: { $0.id == clean.id }) {
            sessions[i] = clean
        } else if matchesActiveFilters(clean) {
            sessions.insert(clean, at: 0)
        }
        // Keep `projects[].mainSessionId` synchronized with live SSE `projectMain` changes.
        if clean.projectMain == true {
            if let pid = clean.projectId ?? projectId(of: clean) {
                for j in projects.indices {
                    if projects[j].id == pid { projects[j].mainSessionId = clean.id }
                    else if projects[j].mainSessionId == clean.id { projects[j].mainSessionId = nil }
                }
            }
        } else if prev?.projectMain == true {
            for j in projects.indices where projects[j].mainSessionId == clean.id {
                projects[j].mainSessionId = nil
            }
        }
        // Keep `openAsks` and routed `sessionAsks` live from summary SSE events.
        // A summary still carrying an ask the authoritative `?asks=1` list dropped is stale; only an
        // `owner_ask` event or the next `?asks=1` load may bring it back.
        if let latest = clean.latestAsk, latest.isPending {
            guard !locallyExpiredAskIds.contains(latest.id) else { return finishUpsert(clean, prev: prev) }
            var enriched = latest
            if enriched.sessionId == nil { enriched.sessionId = clean.id }
            if enriched.host == nil { enriched.host = clean.host }
            if enriched.askerTitle == nil && enriched.sessionId == clean.id { enriched.askerTitle = clean.title }
            if enriched.parentSessionId == clean.id && enriched.parentTitle == nil { enriched.parentTitle = clean.title }
            // A summary only repeats what the server already knows; it never outranks `?asks=1` as a live event.
            upsertOpenAsk(enriched, live: false)
            if enriched.parentSessionId == clean.id && enriched.sessionId != clean.id {
                upsertSessionAsk(enriched, for: clean.id)
            }
        } else if clean.openAskCount == 0 {
            openAsks.removeAll { a in
                if a.sessionId == clean.id { return true }
                if a.parentSessionId == clean.id {
                    let childOpen = a.sessionId.flatMap { cid in sessions.first(where: { $0.id == cid })?.openAskCount } ?? 0
                    return childOpen == 0
                }
                return false
            }
        }
        finishUpsert(clean, prev: prev)
    }

    private func finishUpsert(_ clean: DevSession, prev: DevSession?) {
        if (clean.openAsks != prev?.openAsks || clean.latestAsk?.id != prev?.latestAsk?.id), client() != nil {
            Task { [weak self] in await self?.loadOpenAsks(host: self?.hostFilter) }
        }
        // Preserve detail-only fields (turns, plugins, firstIndex, hasMore, subagents, streamSeq, gitStatus) on open sessions.
        if details[clean.id] != nil { mergeSummary(clean, full: false) }
        publish()
    }

    /// Records that `askId` changed live after any in-flight `?asks=1` request started.
    private func markAskLive(_ askId: String) {
        askLiveSeq += 1
        askLiveTouched[askId] = askLiveSeq
    }

    /// `live`: a real `owner_ask` event (wins over an in-flight `?asks=1` snapshot). Summary repeats pass `false`.
    private func upsertOpenAsk(_ ask: DevOwnerAsk, live: Bool = true) {
        if live { markAskLive(ask.id) }
        if ask.isPending {
            if locallyExpiredAskIds.remove(ask.id) != nil {
                setCachedAskState([ask.id], from: "expired", to: "pending")
            }
            if let idx = openAsks.firstIndex(where: { $0.id == ask.id }) {
                openAsks[idx] = Self.preferRicherAsk(openAsks[idx], ask)
            } else {
                openAsks.insert(ask, at: 0)
            }
        } else {
            locallyExpiredAskIds.remove(ask.id)
            openAsks.removeAll { $0.id == ask.id }
        }
    }

    /// A freshly (re)loaded detail may still say `pending` for asks the authoritative `?asks=1` list dropped
    /// (e.g. a devnode transcript after restart): keep them `expired` until the server lists them again.
    private func reapplyLocalAskExpiry(_ sid: String) {
        guard !locallyExpiredAskIds.isEmpty, var d = details[sid] else { return }
        var changed = false
        func expire(_ list: inout [DevOwnerAsk]) {
            for j in list.indices where list[j].isPending && locallyExpiredAskIds.contains(list[j].id) {
                list[j].state = "expired"
                changed = true
            }
        }
        if var oa = d.ownerAsks { expire(&oa); d.ownerAsks = oa }
        if var turns = d.turns {
            for ti in turns.indices {
                guard var oa = turns[ti].ownerAsks else { continue }
                expire(&oa)
                turns[ti].ownerAsks = oa
            }
            d.turns = turns
        }
        if let la = d.latestAsk, locallyExpiredAskIds.contains(la.id) { d.latestAsk = nil; changed = true }
        if let w = d.waiting, w.isOwnerAsk, locallyExpiredAskIds.contains(w.id) { d.waiting = nil; changed = true }
        if changed { details[sid] = d }
    }

    /// Rewrites the `state` of cached copies (`sessionAsks`, `details[].ownerAsks`, `details[].turns[].ownerAsks`) of `ids`.
    private func setCachedAskState(_ ids: Set<String>, from: String, to: String) {
        guard !ids.isEmpty else { return }
        func hit(_ a: DevOwnerAsk) -> Bool { ids.contains(a.id) && a.state == from }
        for (sid, list) in sessionAsks where list.contains(where: hit) {
            sessionAsks[sid] = list.map { a in
                var a = a
                if hit(a) { a.state = to }
                return a
            }
        }
        for sid in Array(details.keys) {
            guard var d = details[sid] else { continue }
            var changed = false
            if var oa = d.ownerAsks {
                for j in oa.indices where hit(oa[j]) { oa[j].state = to; changed = true }
                d.ownerAsks = oa
            }
            if var turns = d.turns {
                for ti in turns.indices {
                    guard var oa = turns[ti].ownerAsks, oa.contains(where: hit) else { continue }
                    for j in oa.indices where hit(oa[j]) { oa[j].state = to }
                    turns[ti].ownerAsks = oa
                    changed = true
                }
                d.turns = turns
            }
            if changed { details[sid] = d }
        }
    }

    private func upsertSessionAsk(_ ask: DevOwnerAsk, for sessionId: String) {
        var list = sessionAsks[sessionId] ?? []
        if let idx = list.firstIndex(where: { $0.id == ask.id }) {
            list[idx] = Self.preferRicherAsk(list[idx], ask)
        } else {
            list.append(ask)
        }
        sessionAsks[sessionId] = list
    }

    // MARK: detail + live

    public func open(_ id: String) async {
        guard let client = client() else { return }
        let connGen = connectionGen
        let gen = nextRequestSeq()
        openLoadGen[id] = gen
        touchOpened(id)
        trimLive(keeping: id)
        Task { await warm(id) }
        // still followed since the last visit: what is on screen is current, keep it (and its scroll / older pages)
        if sessionStreams[id] != nil, details[id]?.turns != nil { await refreshSummary(id); return }
        // a retry shows "불러오는 중" again, not the last failure
        openFailed[id] = nil
        do {
            let d: DevSessionDetail = try await client.view("devstudio", query: ["session": id, "limit": "30"])
            guard connGen == connectionGen, openLoadGen[id] == gen else { return }
            if var s = d.session {
                if s.autoOrchestrate == nil, let ao = d.autoOrchestrate { s.autoOrchestrate = ao }
                if s.recommendedTeam == nil, let team = d.recommendedTeam { s.recommendedTeam = team }
                let clean = normalizedSession(s)
                // a refresh of a session already on screen keeps the older pages loaded above (dropping them jumped the list)
                details[id] = Self.keepingEarlierPages(old: details[id], page: clean)
                touchDetailCache(id)
                if let i = sessions.firstIndex(where: { $0.id == id }) {
                    if let ao = clean.autoOrchestrate { sessions[i].autoOrchestrate = ao }
                    if let team = clean.recommendedTeam { sessions[i].recommendedTeam = team }
                }
                reapplyLocalAskExpiry(id)
                lastEventIds[id] = clean.streamSeq.map(String.init)
                openFailed[id] = nil
            }
            // only the list's row is known (no conversation loaded): say it failed rather than load forever
            else if details[id]?.turns == nil { openFailed[id] = "세션을 찾지 못했어요. 끝났거나 다른 맥에서 지워졌을 수 있어요."; return }
            if let m = d.models, !m.isEmpty { models = m }
        } catch {
            // a quick switch cancels this load: not an error, and nothing to follow
            if error is CancellationError || (error as? URLError)?.code == .cancelled || Task.isCancelled { return }
            guard connGen == connectionGen, openLoadGen[id] == gen else { return }
            self.error = error.localizedDescription
            if details[id]?.turns == nil { openFailed[id] = "세션을 불러오지 못했어요. 연결을 확인하고 다시 시도해 주세요." }
            return
        }
        // switched away meanwhile and already dropped from the live few: following it would leak a stream
        guard !Task.isCancelled, connGen == connectionGen, openLoadGen[id] == gen, openedOrder.contains(id) else { return }
        follow(id)
    }

    /// The full input/output of a tool call whose page copy was shortened.
    public func fullTool(_ session: String, _ toolId: String, subagent: String? = nil) async -> DevTool? {
        guard let client = client() else { return nil }
        var q = ["session": session, "tool": toolId]
        if let subagent { q["subagent"] = subagent }
        struct R: Decodable { var tool: DevTool? }
        return (try? await client.view("devstudio", query: q, as: R.self))?.tool
    }

    /// One subagent's own transcript (shown in a sheet, not in the main conversation).
    public func subagent(_ session: String, _ sub: String) async -> DevSession? {
        guard let client = client() else { return nil }
        let d: DevSessionDetail? = try? await client.view("devstudio", query: ["session": session, "subagent": sub, "limit": "200"])
        return d?.session
    }

    public func loadEarlier(_ id: String) async {
        guard !loadingEarlierIds.contains(id), let client = client(), let cur = details[id], cur.hasMore == true, let first = cur.firstIndex else { return }
        loadingEarlierIds.insert(id)
        defer { loadingEarlierIds.remove(id) }
        guard let d: DevSessionDetail = try? await client.view("devstudio", query: ["session": id, "before": "\(first)", "limit": "40"]), let s = d.session else { return }
        // Re-read current turns after await so live SSE turns/deltas received during the fetch are never dropped.
        let latest = details[id]?.turns ?? []
        let existingIds = Set(latest.map(\.id))
        let older = (s.turns ?? []).filter { !existingIds.contains($0.id) }
        details[id]?.turns = older + latest
        details[id]?.firstIndex = s.firstIndex
        details[id]?.hasMore = s.hasMore
    }

    /// Leaving a session keeps it live for a while: the last few stay followed, so coming back shows it at once.
    public func close(_ id: String) {
        trimLive(keeping: nil)
    }

    /// Stops following all but the most recently opened few sessions (never the one on screen).
    func trimLive(keeping current: String?) {
        while openedOrder.count > Self.keepLive {
            guard let old = openedOrder.first(where: { $0 != current }) else { return }
            openedOrder.removeAll { $0 == old }
            stopFollowing(old)
            lastEventIds[old] = nil
        }
    }

    func stopFollowing(_ id: String) {
        summaryRequests[id] = nil
        sessionStreamIds[id] = nil
        sessionStreams[id]?.cancel()
        sessionStreams[id] = nil
    }

    static let keepLive = 4
    @ObservationIgnored private var openedOrder: [String] = []
    var followedSessionIds: Set<String> { Set(sessionStreams.keys) }
    func touchOpened(_ id: String) {
        openedOrder.removeAll { $0 == id }
        openedOrder.append(id)
    }

    func follow(_ id: String, reconnecting: Bool = false) {
        guard sessionStreams[id] == nil else { return }
        if !openedOrder.contains(id) { touchOpened(id); trimLive(keeping: id) }
        let taskId = UUID()
        sessionStreamIds[id] = taskId
        sessionStreams[id] = Task { [weak self] in await self?.runSessionStream(id, taskId: taskId, reconnecting: reconnecting) }
    }

    /// Chooses the newest cursor between the last applied SSE event id and the latest snapshot `streamSeq`.
    func resolvedLastEventId(for id: String) -> String? {
        let cached = lastEventIds[id]
        let snapSeq = details[id]?.streamSeq
        switch (cached, snapSeq) {
        case let (c?, s?):
            if let ci = Int(c) { return ci >= s ? c : String(s) }
            return c
        case let (c?, nil):
            return c
        case let (nil, s?):
            return String(s)
        case (nil, nil):
            return nil
        }
    }

    /// Records a server sequence reset (`latestSeq < prev`) into both `lastEventIds` and `details[id]?.streamSeq`
    /// so subsequent reconnects never jump back to stale high IDs even if detail refresh fails.
    func recordSequenceReset(for id: String, to seq: Int) -> String {
        let resetId = String(seq)
        lastEventIds[id] = resetId
        details[id]?.streamSeq = seq
        return resetId
    }

    private func runSessionStream(_ id: String, taskId: UUID, reconnecting: Bool = false) async {
        // a stream that ended on its own must not look alive to open() (it would skip the refresh)
        defer {
            if sessionStreamIds[id] == taskId {
                sessionStreams[id] = nil
                sessionStreamIds[id] = nil
            }
        }
        // Resume strictly at the latest known sequence so reconnects and re-opens never replay or duplicate deltas.
        let connGen = connectionGen
        var lastId: String? = resolvedLastEventId(for: id)
        var reconnect = reconnecting
        var baseDelay = sessionRetryDelay
        let maxDelay = max(baseDelay, .seconds(30))
        var delay = baseDelay
        while !Task.isCancelled && connGen == connectionGen {
            if !isAppActive {
                await waitUntilAppActive()
                if Task.isCancelled || connGen != connectionGen { return }
            }
            guard let client = client() else { return }
            // the stream dropped (server restart, network, foreground resume): what changed meanwhile may not be replayed, read it again
            if reconnect {
                let prevTurnCount = max(details[id]?.turnCount ?? 0, details[id]?.turns?.count ?? 0)
                let prevSeq = lastId.flatMap(Int.init)
                let latestSeq = await refreshSummary(id)
                guard !Task.isCancelled, connGen == connectionGen else { return }
                let updatedTurnCount = details[id]?.turnCount ?? prevTurnCount
                let seqReset = (latestSeq != nil && prevSeq != nil && latestSeq! < prevSeq!)
                let largeSeqGap = (latestSeq != nil && prevSeq != nil && (latestSeq! - prevSeq!) > 50)
                let missedTurns = updatedTurnCount > prevTurnCount
                if seqReset || largeSeqGap || missedTurns {
                    if let latestSeq, seqReset {
                        lastId = recordSequenceReset(for: id, to: latestSeq)
                    }
                    if let fresh: DevSessionDetail = try? await client.view("devstudio", query: ["session": id, "limit": "30"]),
                       let s = fresh.session {
                        // Guard against disconnect/delete/stopFollowing arriving while the refresh request was in flight.
                        guard !Task.isCancelled, connGen == connectionGen, details[id] != nil else { return }
                        let clean = normalizedSession(s)
                        details[id] = Self.keepingEarlierPages(old: details[id], page: clean)
                        touchDetailCache(id)
                        reapplyLocalAskExpiry(id)
                        if let seq = clean.streamSeq { lastId = recordSequenceReset(for: id, to: seq) }
                    }
                }
            }
            reconnect = true
            var r = client.request(client.url("dev/stream", query: ["session": id]))
            if let lastId { r.setValue(lastId, forHTTPHeaderField: "Last-Event-ID") }
            do {
                for try await m in SSE.stream(r, session: client.session, baseURL: client.config.baseURL, announceOpen: true) {
                    guard !Task.isCancelled, connGen == connectionGen else { return }
                    if let retryMs = m.retry {
                        baseDelay = .seconds(min(60, max(0.1, Double(retryMs) / 1000.0)))
                    }
                    if m.event == SSE.openEvent {
                        delay = baseDelay
                        continue
                    }
                    if let eid = m.id {
                        lastId = eid
                        lastEventIds[id] = eid
                        if let seq = Int(eid) { details[id]?.streamSeq = seq }
                    }
                    guard let ev = DevStreamEvent.parse(m) else { continue }
                    apply(ev, to: id)
                }
            } catch APIError.unauthorized {
                return
            } catch is CancellationError {
                return
            } catch APIError.locked(let retryAfter) {
                if Task.isCancelled || connGen != connectionGen { return }
                try? await Task.sleep(for: .seconds(Double(max(1, retryAfter))))
                continue
            } catch APIError.rateLimited {
                if Task.isCancelled || connGen != connectionGen { return }
                delay = max(Self.doubledDelay(delay, cap: .seconds(60)), .seconds(5))
                try? await Task.sleep(for: Self.jitteredDelay(delay))
                continue
            } catch APIError.notFound {
                // v1: poll the detail while it runs.
                while !Task.isCancelled && connGen == connectionGen {
                    if !isAppActive {
                        await waitUntilAppActive()
                        if Task.isCancelled || connGen != connectionGen { break }
                    }
                    try? await Task.sleep(for: .seconds(details[id]?.isBusy == true ? 1.5 : 8))
                    guard !Task.isCancelled, connGen == connectionGen else { break }
                    guard isAppActive else { continue }
                    if let d: DevSessionDetail = try? await client.view("devstudio", query: ["session": id]), let s = d.session {
                        guard !Task.isCancelled, connGen == connectionGen, details[id] != nil else { break }
                        let clean = normalizedSession(s)
                        details[id] = clean
                        touchDetailCache(id)
                        reapplyLocalAskExpiry(id)
                        lastEventIds[id] = clean.streamSeq.map(String.init)
                    }
                }
                return
            } catch {}
            if Task.isCancelled || connGen != connectionGen { return }
            try? await Task.sleep(for: Self.jitteredDelay(delay))
            delay = Self.doubledDelay(delay, cap: maxDelay)
        }
    }

    /// Coalesced resync of a session's latest 30 turns when an SSE delta/tool arrives for an unknown `turnId`.
    func scheduleSessionTurnResync(_ id: String) {
        guard !resyncingSessionIds.contains(id), let client = client() else { return }
        if let last = lastSessionResyncAt[id], Date.now.timeIntervalSince(last) < 1.0 { return }
        resyncingSessionIds.insert(id)
        lastSessionResyncAt[id] = .now
        let connGen = connectionGen
        Task { [weak self] in
            defer { self?.resyncingSessionIds.remove(id) }
            guard let fresh: DevSessionDetail = try? await client.view("devstudio", query: ["session": id, "limit": "30"]),
                  let s = fresh.session,
                  let self,
                  connGen == self.connectionGen,
                  self.details[id] != nil else { return }
            let clean = self.normalizedSession(s)
            self.details[id] = Self.keepingEarlierPages(old: self.details[id], page: clean)
            self.touchDetailCache(id)
            self.reapplyLocalAskExpiry(id)
            if let seq = clean.streamSeq {
                _ = self.recordSequenceReset(for: id, to: seq)
            }
        }
    }

    func apply(_ ev: DevStreamEvent, to id: String) {
        summaryRequests[id] = nil
        switch ev {
        case .status(_, let st):
            let active = (st == "running" || st == "reviewing")
            details[id]?.status = st
            reconcileTerminalStatus(id, status: st)
            if !active { details[id]?.statusNote = nil }
            if let i = sessions.firstIndex(where: { $0.id == id }) {
                sessions[i].status = st
                if !active { sessions[i].statusNote = nil }
                publish()
            }
        case .turn(let t):
            var turns = details[id]?.turns ?? []
            if let i = turns.firstIndex(where: { $0.id == t.id }) {
                turns[i] = t
            } else if t.role == "user",
                      let i = turns.lastIndex(where: { $0.isLocal && $0.role == "user" && Self.sameOwnerText($0.text, t.text) }) {
                // the server's copy of a message sent from here: it takes the local one's place (never shown twice)
                var mergedTurn = t
                if (mergedTurn.images?.isEmpty ?? true) && (mergedTurn.attachments?.isEmpty ?? true),
                   let localImgs = turns[i].images, !localImgs.isEmpty {
                    mergedTurn.images = localImgs
                }
                turns[i] = mergedTurn
            } else if t.collabRole == "consult",
                      let asking = turns.lastIndex(where: { $0.role == "assistant" && $0.isRunning && $0.collabRole != "consult" }) {
                // a consult (question and answer) happens inside the asking turn: show it before that turn's answer,
                // as the stored transcript has it
                turns.insert(t, at: asking)
            } else {
                turns.append(t)
            }
            details[id]?.turns = turns
            if let i = sessions.firstIndex(where: { $0.id == id }) {
                if !t.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    sessions[i].lastLine = String(t.text.prefix(100))
                }
                if t.at > sessions[i].updatedAt { sessions[i].updatedAt = t.at }
            }
        case .delta(let turnId, let text):
            guard let i = details[id]?.turns?.firstIndex(where: { $0.id == turnId }) else {
                scheduleSessionTurnResync(id)
                return
            }
            details[id]?.turns?[i].text += text
        case .tool(let turnId, let tool):
            guard let i = details[id]?.turns?.firstIndex(where: { $0.id == turnId }) else {
                scheduleSessionTurnResync(id)
                return
            }
            var tools = details[id]?.turns?[i].tools ?? []
            if let j = tools.firstIndex(where: { $0.id == tool.id }) { tools[j] = tool } else { tools.append(tool) }
            details[id]?.turns?[i].tools = tools
        case .session(let s): upsert(s)
        case .permission(let turnId, let p):
            guard let i = details[id]?.turns?.firstIndex(where: { $0.id == turnId }) else { return }
            var list = details[id]?.turns?[i].permissions ?? []
            if let j = list.firstIndex(where: { $0.id == p.id }) { list[j] = p } else { list.append(p) }
            details[id]?.turns?[i].permissions = list
            if !p.isPending { clearWaiting(id, p.id) }
        case .proposal(let turnId, let p):
            guard let i = details[id]?.turns?.firstIndex(where: { $0.id == turnId }) else { return }
            var list = details[id]?.turns?[i].proposals ?? []
            if let j = list.firstIndex(where: { $0.id == p.id }) { list[j] = p } else { list.append(p) }
            details[id]?.turns?[i].proposals = list
            if !p.isPending { clearWaiting(id, p.id) }
        case .ownerAsk(let turnId, let ask):
            var enriched = ask
            if enriched.host == nil { enriched.host = session(id)?.host }
            if enriched.sessionId == nil { enriched.sessionId = id }
            upsertOpenAsk(enriched)

            var matchedTurn = false
            if let i = details[id]?.turns?.firstIndex(where: { $0.id == turnId }) {
                var list = details[id]?.turns?[i].ownerAsks ?? []
                if let j = list.firstIndex(where: { $0.id == enriched.id }) { list[j] = Self.preferRicherAsk(list[j], enriched) }
                else { list.append(enriched) }
                details[id]?.turns?[i].ownerAsks = list
                matchedTurn = true
            } else if let turns = details[id]?.turns,
                      let i = turns.firstIndex(where: { $0.ownerAsks?.contains(where: { $0.id == enriched.id }) == true }),
                      let j = turns[i].ownerAsks?.firstIndex(where: { $0.id == enriched.id }) {
                details[id]?.turns?[i].ownerAsks?[j] = Self.preferRicherAsk(turns[i].ownerAsks![j], enriched)
                matchedTurn = true
            }
            if !matchedTurn || sessionAsks[id]?.contains(where: { $0.id == enriched.id }) == true {
                upsertSessionAsk(enriched, for: id)
            }
            // Keep related sessions (asking child or parent coordinator) synchronized if also open or cached.
            let relatedIds = Set([id, enriched.sessionId, enriched.parentSessionId].compactMap { $0 })
            for sid in relatedIds where sid != id {
                if let turns = details[sid]?.turns {
                    for ti in turns.indices {
                        if let ai = turns[ti].ownerAsks?.firstIndex(where: { $0.id == enriched.id }) {
                            details[sid]?.turns?[ti].ownerAsks?[ai] = Self.preferRicherAsk(turns[ti].ownerAsks![ai], enriched)
                        }
                    }
                }
                if sessionAsks[sid]?.contains(where: { $0.id == enriched.id }) == true || (enriched.parentSessionId == sid && enriched.isPending) {
                    upsertSessionAsk(enriched, for: sid)
                }
            }
            if !enriched.isPending {
                for sid in relatedIds {
                    clearWaiting(sid, enriched.id)
                    if details[sid]?.latestAsk?.id == enriched.id { details[sid]?.latestAsk = nil }
                    if let cur = details[sid]?.openAsks, cur > 0 { details[sid]?.openAsks = cur > 1 ? cur - 1 : nil }
                    if let idx = sessions.firstIndex(where: { $0.id == sid }) {
                        if sessions[idx].latestAsk?.id == enriched.id { sessions[idx].latestAsk = nil }
                        if let cur = sessions[idx].openAsks, cur > 0 { sessions[idx].openAsks = cur > 1 ? cur - 1 : nil }
                    }
                }
                publish()
            } else {
                for sid in relatedIds {
                    if details[sid] != nil {
                        details[sid]?.latestAsk = enriched
                        if (details[sid]?.openAsks ?? 0) == 0 { details[sid]?.openAsks = 1 }
                    }
                    if let idx = sessions.firstIndex(where: { $0.id == sid }) {
                        sessions[idx].latestAsk = enriched
                        if (sessions[idx].openAsks ?? 0) == 0 { sessions[idx].openAsks = 1 }
                    }
                }
                publish()
            }
        case .statusNote(_, let message, let phase, let progress):
            // Ignore late status_note events arriving after a session has already stopped/finished.
            let isActive = (details[id]?.isRunning == true) || (sessions.first(where: { $0.id == id })?.isRunning == true)
            guard isActive else { return }
            let prefix = [phase, progress.map { "\($0)%" }].compactMap { $0 }.joined(separator: " · ")
            let formatted = prefix.isEmpty ? message : "[\(prefix)] \(message)"
            details[id]?.statusNote = formatted
            if let i = sessions.firstIndex(where: { $0.id == id }) { sessions[i].statusNote = formatted }
        case .queue(_, let q):
            setQueue(id, q)
        case .collab(_, let c):
            details[id]?.collab = c
            if let i = sessions.firstIndex(where: { $0.id == id }) { sessions[i].collab = c }
        case .rateLimit(let reading):
            applyLiveRateLimit(reading)
        }
    }

    // MARK: actions

    @discardableResult
    func actResult(_ action: String, _ body: [String: JSONValue]) async -> Result<JSONValue, Error> {
        guard let client = client() else {
            let err = APIError.offline
            self.error = "서버에 연결되어 있지 않아요."
            return .failure(err)
        }
        do {
            let r: JSONValue = try await client.action("devstudio", action, body)
            error = nil
            return .success(r)
        } catch {
            self.error = error.localizedDescription
            return .failure(error)
        }
    }

    @discardableResult
    func act(_ action: String, _ body: [String: JSONValue]) async -> JSONValue? {
        switch await actResult(action, body) {
        case .success(let r): return r
        case .failure: return nil
        }
    }

    public func project(_ id: String?) -> DevProject? {
        guard let id else { return nil }
        return projects.first { $0.id == id }
    }

    /// Optional user-defined legacy folder aliases per project id (empty by default for open-source installs).
    static let legacyProjectPaths: [String: [String]] = [:]

    /// The project a session belongs to: its own `projectId`, else its parent's, else the project whose folder
    /// (today's or the one before the move) holds the session's repo. Longest matching folder wins.
    public func projectId(of s: DevSession) -> String? {
        if let id = s.projectId, project(id) != nil { return id }
        var cur = s
        var hops = 0
        while let parent = cur.parentId, let p = sessions.first(where: { $0.id == parent }), hops < 4 {
            if let id = p.projectId, project(id) != nil { return id }
            cur = p; hops += 1
        }
        let path = s.repoPath
        var best: (id: String, len: Int)?
        for p in projects {
            var roots = p.repos
            if let f = p.folder, !f.isEmpty { roots.append(f) }
            roots += Self.legacyProjectPaths[p.id] ?? []
            for r in roots where path == r || path.hasPrefix(r.hasSuffix("/") ? r : r + "/") {
                if r.count > (best?.len ?? 0) { best = (p.id, r.count) }
            }
        }
        return best?.id
    }

    /// Where a session shows in the list: a project (`project:<id>`), one of the owner's own folders, or its repo.
    /// A move ("폴더로 옮기기") wins; otherwise a session sits in the project its path belongs to.
    public func groupKey(of s: DevSession, in byId: [String: DevSession]) -> String {
        let k = org.folderKey(of: s, in: byId)
        if k.hasPrefix("project:") {
            if project(String(k.dropFirst(8))) != nil { return k }
        } else if org.isCustom(k) {
            return k
        }
        if let pid = projectId(of: s) { return "project:" + pid }
        return k.hasPrefix("project:") ? s.repoKey : k
    }

    /// Sessions of one project (coordinators and their children), newest first.
    public func sessions(inProject id: String) -> [DevSession] {
        sessions.filter { projectId(of: $0) == id }.sorted { $0.updatedAt > $1.updatedAt }
    }

    /// Creates or updates a project (`id` empty → new). Returns the saved project, or nil (see `error`).
    @discardableResult
    public func saveProject(_ p: DevProject, isNew: Bool) async -> DevProject? {
        var dict: [String: JSONValue] = [
            "name": .string(p.name), "host": .string(p.host),
            "repos": .array(p.repos.map { .string($0) }), "primaryRepo": .string(p.primaryRepo),
            "roles": .object([
                "coordinator": .string(p.roles.coordinator),
                "ui": .array(p.roles.ui.map { .string($0) }),
                "backend": .array(p.roles.backend.map { .string($0) }),
                "review": .array(p.roles.review.map { .string($0) }),
            ]),
            "orchestration": .string(p.orchestration), "worktree": .bool(p.worktree),
        ]
        if !isNew { dict["id"] = .string(p.id) }
        if let a = p.aliases, !a.isEmpty { dict["aliases"] = .array(a.map { .string($0) }) }
        if let f = p.folder, !f.isEmpty { dict["folder"] = .string(f) }
        dict["testCommand"] = .string(p.testCommand ?? "")
        dict["notes"] = .string(p.notes ?? "")
        guard let r = await act("projectSave", ["project": .object(dict)]) else { return nil }
        let saved: DevProject? = r["project"].flatMap { v in
            (try? JSONEncoder().encode(v)).flatMap { try? AXJSON.decoder.decode(DevProject.self, from: $0) }
        }
        if let saved {
            if let i = projects.firstIndex(where: { $0.id == saved.id }) { projects[i] = saved } else { projects.append(saved) }
        }
        await reloadQuietly()
        return saved
    }

    /// The main session of a project (server pointer, else a session flagged `projectMain`).
    public func mainSession(ofProject id: String) -> DevSession? {
        if let sid = project(id)?.mainSessionId, let s = session(sid) { return s }
        return sessions.first { $0.projectMain == true && projectId(of: $0) == id }
    }

    public func isProjectMain(_ s: DevSession) -> Bool {
        if s.projectMain == true { return true }
        return projects.contains { $0.mainSessionId == s.id }
    }

    /// Makes `sessionId` the project's main session (nil clears it): it then leads the project's work through child sessions.
    @discardableResult
    public func setProjectMain(_ projectId: String, sessionId: String?) async -> Bool {
        let prevProjects = projects
        let prevSessionMain = Dictionary(uniqueKeysWithValues: sessions.map { ($0.id, ($0.projectMain, $0.projectId)) })
        let prevDetailMain = Dictionary(uniqueKeysWithValues: details.map { ($0.key, ($0.value.projectMain, $0.value.projectId)) })
        let previousMainId = projects.first(where: { $0.id == projectId })?.mainSessionId

        if let i = projects.firstIndex(where: { $0.id == projectId }) { projects[i].mainSessionId = sessionId }
        if let sessionId {
            for j in projects.indices where projects[j].id != projectId && projects[j].mainSessionId == sessionId {
                projects[j].mainSessionId = nil
            }
        }
        if let previousMainId, previousMainId != sessionId {
            if let i = sessions.firstIndex(where: { $0.id == previousMainId }) { sessions[i].projectMain = nil }
            details[previousMainId]?.projectMain = nil
        }
        if let sessionId {
            if let i = sessions.firstIndex(where: { $0.id == sessionId }) {
                sessions[i].projectMain = true
                sessions[i].projectId = projectId
            }
            if details[sessionId] != nil {
                details[sessionId]?.projectMain = true
                details[sessionId]?.projectId = projectId
            }
        }

        var body: [String: JSONValue] = ["projectId": .string(projectId)]
        body["sessionId"] = sessionId.map(JSONValue.string) ?? .null
        guard await act("projectSetMain", body) != nil else {
            projects = prevProjects
            for i in sessions.indices {
                if let prev = prevSessionMain[sessions[i].id] {
                    sessions[i].projectMain = prev.0
                    sessions[i].projectId = prev.1
                }
            }
            for (k, prev) in prevDetailMain where details[k] != nil {
                details[k]?.projectMain = prev.0
                details[k]?.projectId = prev.1
            }
            return false
        }
        if let sessionId {
            await move([sessionId], to: "project:" + projectId)
        }
        await reloadQuietly()
        return true
    }

    /// Puts sessions in a project on the server too (children then inherit it); rolls back on failure.
    @discardableResult
    public func setProject(_ ids: [String], projectId: String?) async -> Bool {
        let connGen = connectionGen
        let prevSessionProjects = Dictionary(uniqueKeysWithValues: ids.compactMap { sid -> (String, String?)? in
            guard let row = sessions.first(where: { $0.id == sid }) else { return nil }
            return (sid, row.projectId)
        })
        let prevDetailProjects = Dictionary(uniqueKeysWithValues: ids.compactMap { sid -> (String, String?)? in
            guard let d = details[sid] else { return nil }
            return (sid, d.projectId)
        })
        for sid in ids {
            if let i = sessions.firstIndex(where: { $0.id == sid }) { sessions[i].projectId = projectId }
            if details[sid] != nil { details[sid]?.projectId = projectId }
        }
        var body: [String: JSONValue] = ["sessionIds": .array(ids.map(JSONValue.string))]
        body["projectId"] = projectId.map(JSONValue.string) ?? .null
        guard await act("setProject", body) != nil else {
            if connGen == connectionGen {
                for (sid, prev) in prevSessionProjects {
                    if let i = sessions.firstIndex(where: { $0.id == sid }) { sessions[i].projectId = prev }
                }
                for (sid, prev) in prevDetailProjects where details[sid] != nil {
                    details[sid]?.projectId = prev
                }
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

    public func create(
        host: String,
        repoPath: String,
        prompt: String,
        models: [String],
        images: [String],
        worktree: Bool,
        baseRef: String? = nil,
        branchPrefix: String? = nil,
        projectId: String? = nil
    ) async -> String? {
        var body: [String: JSONValue] = ["host": .string(host), "repoPath": .string(repoPath), "prompt": .string(prompt),
                                         "models": .array(models.map { .string($0) }), "model": .string(models.first ?? "claude:opus"),
                                         "worktree": .bool(worktree)]
        if let projectId { body["projectId"] = .string(projectId) }
        if !images.isEmpty { body["images"] = .array(images.map { .string($0) }) }
        if let baseRef, !baseRef.trimmingCharacters(in: .whitespaces).isEmpty { body["baseRef"] = .string(baseRef.trimmingCharacters(in: .whitespaces)) }
        if let branchPrefix, !branchPrefix.trimmingCharacters(in: .whitespaces).isEmpty { body["branchPrefix"] = .string(branchPrefix.trimmingCharacters(in: .whitespaces)) }
        guard let r = await act("create", body), let id = r["sessionId"]?.string else { return nil }
        await reloadQuietly()
        return id
    }

    /// `collab`: "discuss" | "build" | "ship" runs the server's multi-AI harness with `targets` as members (order matters).
    /// Returns `true` when the server accepted the message/queue, `false` on network or server failure (rolling back optimistic UI).
    @discardableResult
    public func send(
        _ id: String,
        prompt: String,
        targets: [String],
        mode: String,
        images: [String],
        collab: String? = nil,
        testCommand: String? = nil,
        optimisticImages: [DevImageRef]? = nil
    ) async -> Bool {
        let clientId = UUID().uuidString
        var body: [String: JSONValue] = [
            "sessionId": .string(id),
            "prompt": .string(prompt),
            "mode": .string(mode),
            "clientId": .string(clientId),
        ]
        if let collab, targets.count >= 2 {
            var c: [String: JSONValue] = ["kind": .string(collab), "members": .array(targets.map { .string($0) })]
            if let t = testCommand, !t.isEmpty { c["testCommand"] = .string(t) }
            body["collab"] = .object(c)
        }
        if !targets.isEmpty { body["targets"] = .array(targets.map { .string($0) }); body["model"] = .string(targets[0]) }
        if !images.isEmpty { body["images"] = .array(images.map { .string($0) }) }
        let connGen = connectionGen
        let localId = "local-\(clientId)"
        sentNonce[id, default: 0] += 1
        let previousStatus = details[id]?.status
        let previousRowStatus = sessions.first(where: { $0.id == id })?.status
        // The agent is busy: the server queues the message (like Claude desktop), so show it in the queue at once
        // and explicitly signal `queue: true` so brief server transitions never race with the active turn.
        let busy = details[id]?.isActivelyBusy() == true && collab == nil
        if busy {
            body["queue"] = .bool(true)
            let q = (details[id]?.queue ?? []) + [DevQueuedMessage(id: localId, text: prompt, images: images.isEmpty ? nil : images, targets: targets.isEmpty ? nil : targets, mode: mode)]
            setQueue(id, q)
        } else {
            // Optimistic owner turn so the screen answers at once (carrying attached images/files immediately).
            let optimistic = DevTurn(
                id: localId,
                role: "user",
                text: prompt,
                status: "done",
                images: (optimisticImages?.isEmpty == false) ? optimisticImages : nil
            )
            // Read first, then write: `details[id]?.turns = …details…` opens the write before the right side reads
            // `details` again, which is an exclusivity violation (crashed the app on every send).
            let withOptimistic = (details[id]?.turns ?? []) + [optimistic]
            details[id]?.turns = withOptimistic
            details[id]?.status = "running"
            if let i = sessions.firstIndex(where: { $0.id == id }) {
                sessions[i].status = "running"
            }
        }
        error = nil
        let r = await act("send", body)
        guard connGen == connectionGen else { return false }
        guard let r else {
            if busy {
                setQueue(id, (details[id]?.queue ?? []).filter { $0.id != localId })
            } else {
                // Always roll back optimistic turn & running status when send fails (including when disconnected).
                let withoutLocal = (details[id]?.turns ?? []).filter { $0.id != localId }
                details[id]?.turns = withoutLocal
                details[id]?.status = previousStatus ?? "idle"
                if let i = sessions.firstIndex(where: { $0.id == id }), let previousRowStatus {
                    sessions[i].status = previousRowStatus
                }
            }
            return false
        }
        if let s = try? AXJSON.decoder.decode(DevSession.self, from: JSONEncoder().encode(r["session"] ?? .null)) {
            details[id] = mergedAfterSend(old: details[id], server: s, localId: localId)
            touchDetailCache(id)
            reapplyLocalAskExpiry(id)
            if let i = sessions.firstIndex(where: { $0.id == id }) {
                sessions[i].status = s.status
            }
        }
        if r["queued"] != nil || r["queue"] != nil {
            // queued (also when the agent got busy between our look and the server's): no owner turn yet
            let withoutLocal = (details[id]?.turns ?? []).filter { $0.id != localId }
            details[id]?.turns = withoutLocal
            if let q = Self.decodeQueue(r["queue"]) { setQueue(id, q) }
        }
        follow(id)
        return true
    }

    /// The session the server answers a send with is only its last page, and may not hold the new owner message yet.
    /// Replacing the screen with it dropped the older pages (the chat jumped to the top) and showed the message twice
    /// while the stream caught up. Keep the older turns on screen, take the server's page, and keep the local message
    /// only until the server's copy of it is there.
    func mergedAfterSend(old: DevSession?, server: DevSession, localId: String) -> DevSession {
        guard let old, let oldTurns = old.turns else { return server }
        // A summary without turns (a slow remote host answers with the row only): taking it emptied the chat, which
        // showed "불러오는 중" for a moment and left the list scrolled to the top. Keep what is on screen.
        guard let page = server.turns else {
            var merged = server
            merged.turns = oldTurns
            merged.firstIndex = old.firstIndex
            merged.hasMore = old.hasMore
            return merged
        }
        var merged = server
        let pageIds = Set(page.map(\.id))
        let earlier = oldTurns.prefix { !pageIds.contains($0.id) }.filter { !$0.isLocal }
        var turns = Array(earlier) + page
        // turns the stream already added after the server built its page
        let earlierIds = Set(earlier.map(\.id))
        turns += oldTurns.filter { !pageIds.contains($0.id) && !$0.isLocal && !earlierIds.contains($0.id) }
        if let local = oldTurns.first(where: { $0.id == localId }) {
            if let idx = turns.lastIndex(where: { $0.role == "user" && Self.sameOwnerText($0.text, local.text) }) {
                if (turns[idx].images?.isEmpty ?? true) && (turns[idx].attachments?.isEmpty ?? true),
                   let localImgs = local.images, !localImgs.isEmpty {
                    turns[idx].images = localImgs
                }
            } else {
                turns.append(local)
            }
        }
        merged.turns = turns
        if !earlier.isEmpty { merged.firstIndex = old.firstIndex; merged.hasMore = old.hasMore }
        return merged
    }

    /// The last page the server sent, with the older turns already on screen kept above it when they connect to it.
    /// A page that does not overlap what is loaded (a long gap) replaces it, so turns are never shown out of order.
    /// Local (unsent) owner bubbles are not kept: the page is the server's truth for what was sent.
    static func keepingEarlierPages(old: DevSession?, page: DevSession) -> DevSession {
        guard let old, let oldTurns = old.turns, !oldTurns.isEmpty else { return page }
        guard let pageTurns = page.turns else {
            var merged = page
            merged.turns = oldTurns
            merged.firstIndex = old.firstIndex
            merged.hasMore = old.hasMore
            return merged
        }
        guard let firstPageId = pageTurns.first?.id, let cut = oldTurns.firstIndex(where: { $0.id == firstPageId }), cut > 0 else {
            return page
        }
        var merged = page
        merged.turns = oldTurns[..<cut].filter { !$0.isLocal } + pageTurns
        merged.firstIndex = old.firstIndex
        merged.hasMore = old.hasMore
        return merged
    }

    static func sameOwnerText(_ a: String, _ b: String) -> Bool {
        a.trimmingCharacters(in: .whitespacesAndNewlines) == b.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    static func decodeQueue(_ v: JSONValue?) -> [DevQueuedMessage]? {
        guard let v, let data = try? JSONEncoder().encode(v) else { return nil }
        return try? AXJSON.decoder.decode([DevQueuedMessage].self, from: data)
    }

    /// Replaces a session's queue in the detail and in the list.
    func setQueue(_ id: String, _ q: [DevQueuedMessage]) {
        summaryRequests[id] = nil
        let value: [DevQueuedMessage]? = q.isEmpty ? nil : q
        if details[id] != nil { details[id]?.queue = value }
        if let i = sessions.firstIndex(where: { $0.id == id }) { sessions[i].queue = value }
    }

    /// A queued message: "edit" (with `text`), "delete", or "now" (바로 실행: the running turn stops, this one goes next).
    public func queue(_ id: String, item: DevQueuedMessage, op: String, text: String? = nil) async {
        let before = session(id)?.queue ?? []
        switch op {
        case "delete": setQueue(id, before.filter { $0.id != item.id })
        case "edit":
            setQueue(id, before.map { m in
                guard m.id == item.id, let text else { return m }
                var x = m; x.text = text; return x
            })
        case "now": setQueue(id, [item] + before.filter { $0.id != item.id })
        default: break
        }
        var body: [String: JSONValue] = ["sessionId": .string(id), "id": .string(item.id), "op": .string(op)]
        if op == "edit", let text { body["text"] = .string(text) }
        guard let r = await act("queue", body) else { setQueue(id, before); return }
        if let q = Self.decodeQueue(r["queue"]) { setQueue(id, q) }
        if op == "now" { follow(id) }
    }

    /// 모든 작업 묻기 on ("ask") or off ("auto").
    public func setApprovalMode(_ id: String, ask: Bool) async { await setMode(id, ask ? "ask" : "auto") }

    /// auto (routine work goes on) | ask (every step asks) | plan (read and plan only). False when it did not change.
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

    /// Thinking effort for the session's next answers (nil = the AI's default).
    public func setEffort(_ id: String, _ effort: String?) async {
        let old = session(id)?.effort
        setEffortLocally(id, effort)
        guard let r = await act("effort", ["sessionId": .string(id), "effort": .string(effort ?? "")]) else {
            setEffortLocally(id, old); return
        }
        setEffortLocally(id, r["effort"]?.string)
    }

    func setEffortLocally(_ id: String, _ effort: String?) {
        if details[id] != nil { details[id]?.effort = effort }
        if let i = sessions.firstIndex(where: { $0.id == id }) { sessions[i].effort = effort }
    }

    /// Toggles automatic multi-model orchestration & cross-review for a root session.
    public func setAutoOrchestrate(sessionId: String, enabled: Bool) async {
        let old = session(sessionId)?.autoOrchestrate
        setAutoOrchestrateLocally(sessionId, enabled)
        guard let client = client() else {
            setAutoOrchestrateLocally(sessionId, old)
            return
        }
        do {
            let r: JSONValue = try await client.action(
                "devstudio",
                "setAutoOrchestrate",
                ["sessionId": .string(sessionId), "enabled": .bool(enabled)],
                as: JSONValue.self
            )
            if let serverEnabled = r["autoOrchestrate"]?.bool ?? r["enabled"]?.bool {
                setAutoOrchestrateLocally(sessionId, serverEnabled)
            }
            if let teamValue = r["recommendedTeam"],
               let data = try? JSONEncoder().encode(teamValue),
               let team = try? AXJSON.decoder.decode(DevOrchestrationTeam.self, from: data) {
                setRecommendedTeamLocally(sessionId, team)
            }
        } catch {
            self.error = error.localizedDescription
            setAutoOrchestrateLocally(sessionId, old)
        }
    }

    func setAutoOrchestrateLocally(_ id: String, _ enabled: Bool?) {
        if details[id] != nil { details[id]?.autoOrchestrate = enabled }
        if let i = sessions.firstIndex(where: { $0.id == id }) { sessions[i].autoOrchestrate = enabled }
    }

    func setRecommendedTeamLocally(_ id: String, _ team: DevOrchestrationTeam?) {
        if details[id] != nil { details[id]?.recommendedTeam = team }
        if let i = sessions.firstIndex(where: { $0.id == id }) { sessions[i].recommendedTeam = team }
    }

    /// "새 대화로 시작": the AIs forget the conversation so far (the transcript stays on screen).
    public func clearContext(_ id: String) async {
        guard let r = await act("clearContext", ["sessionId": .string(id)]),
              let t = try? AXJSON.decoder.decode(DevTurn.self, from: JSONEncoder().encode(r["turn"] ?? .null)) else { return }
        // the list stream may lag: mark the new start here so the meter, the copy note and the plan button agree at once
        // (the note itself often arrives first on the session stream, so this never depends on adding it)
        if details[id] != nil { details[id]?.clearedAt = t.at }
        if let i = sessions.firstIndex(where: { $0.id == id }) { sessions[i].clearedAt = t.at }
        guard details[id] != nil, details[id]?.turns?.contains(where: { $0.id == t.id }) != true else { return }
        // read first, then write (a read inside the write is an exclusivity violation: a crash)
        let next = (details[id]?.turns ?? []) + [t]
        details[id]?.turns = next
    }

    /// Starts the session's AI on its Mac now, so the first answer does not wait for it to boot. Best effort.
    public func warm(_ id: String) async {
        guard let client = client() else { return }
        let _: JSONValue? = try? await client.action("devstudio", "warm", ["sessionId": .string(id)])
    }

    /// Files of the session's folder matching what follows `@` (for `@파일`).
    public func files(_ id: String, matching q: String) async -> [String] {
        guard let client = client() else { return [] }
        guard let r: JSONValue = try? await client.action("devstudio", "files", ["sessionId": .string(id), "q": .string(q)]) else { return [] }
        return r["files"]?.array.compactMap(\.string) ?? []
    }

    func setApprovalModeLocally(_ id: String, _ mode: String?) {
        if details[id] != nil { details[id]?.approvalMode = mode }
        if let i = sessions.firstIndex(where: { $0.id == id }) { sessions[i].approvalMode = mode }
    }

    /// What the session's agents load (instruction files, memory, the AX harness brief). Read-only.
    public func instructions(_ id: String) async throws -> DevInstructions {
        guard let client = client() else { throw APIError.unauthorized }
        struct R: Decodable { var instructions: DevInstructions }
        let r: R = try await client.action("devstudio", "instructions", ["sessionId": .string(id)])
        return r.instructions
    }

    /// The owner answered (or the card closed): the list's 확인 필요 and the Live Activity drop it at once.
    func clearWaiting(_ id: String, _ cardId: String) {
        var changed = false
        if let k = sessions.firstIndex(where: { $0.id == id }), sessions[k].waiting?.id == cardId { sessions[k].waiting = nil; changed = true }
        if details[id]?.waiting?.id == cardId { details[id]?.waiting = nil }
        if changed { publish() }
    }

    /// Restores a previously cleared `waiting` banner on optimistic rollback (if no newer waiting state replaced it).
    private func restoreWaiting(_ id: String, _ prev: DevWaiting?) {
        guard let prev else { return }
        var changed = false
        if let k = sessions.firstIndex(where: { $0.id == id }), sessions[k].waiting == nil {
            sessions[k].waiting = prev
            changed = true
        }
        if details[id] != nil, details[id]?.waiting == nil {
            details[id]?.waiting = prev
        }
        if changed { publish() }
    }

    /// Answers a live agent's approval card: "allow" | "allow_session" | "deny". Shows the answer at once.
    /// Marks `"expired"` only when the server explicitly returns `410 Gone` or `404 Not Found`;
    /// transient/network errors roll back to `"pending"` and surface `error`.
    public func answer(_ id: String, permission p: DevPermission, decision: String) async {
        let connGen = connectionGen
        let prevWaiting = sessions.first(where: { $0.id == id })?.waiting ?? details[id]?.waiting
        let shown = decision == "deny" ? "denied" : "allowed"
        setPermission(id, p.id, from: "pending", to: shown, forSession: decision == "allow_session")
        clearWaiting(id, p.id)
        switch await actResult("permission", ["sessionId": .string(id), "permissionId": .string(p.id), "decision": .string(decision)]) {
        case .success:
            break
        case .failure(let err):
            guard connGen == connectionGen else { return }
            if let api = err as? APIError, api == .gone || api == .notFound {
                setPermission(id, p.id, from: shown, to: "expired", forSession: false)
                error = nil
            } else {
                setPermission(id, p.id, from: shown, to: "pending", forSession: false)
                if prevWaiting?.id == p.id { restoreWaiting(id, prevWaiting) }
            }
        }
    }

    /// Answers a sub-session proposal: create it (optionally with another title or AI) or not. Returns the new child id.
    @discardableResult
    public func answer(_ id: String, proposal p: DevProposal, create: Bool, title: String? = nil, model: String? = nil) async -> String? {
        let t = title?.trimmingCharacters(in: .whitespacesAndNewlines)
        return await answer(id, proposalId: p.id, create: create,
                            title: t.flatMap { $0.isEmpty || $0 == p.title ? nil : $0 }, model: model == p.model ? nil : model)
    }

    /// The same by id (the 확인 필요 list has no card, only the session's `waiting`): the agent's title and AI as they are.
    @discardableResult
    public func answer(_ id: String, proposalId: String, create: Bool, title: String? = nil, model: String? = nil) async -> String? {
        let connGen = connectionGen
        let prevWaiting = sessions.first(where: { $0.id == id })?.waiting ?? details[id]?.waiting
        var body: [String: JSONValue] = ["sessionId": .string(id), "proposalId": .string(proposalId), "decision": .string(create ? "create" : "decline")]
        if create, let title { body["title"] = .string(title) }
        if create, let model { body["model"] = .string(model) }
        clearWaiting(id, proposalId)
        switch await actResult("subsession", body) {
        case .failure(let err):
            guard connGen == connectionGen else { return nil }
            if let api = err as? APIError, api == .gone || api == .notFound {
                setProposal(id, proposalId, state: "expired", childId: nil)
                error = nil
            } else {
                if prevWaiting?.id == proposalId { restoreWaiting(id, prevWaiting) }
            }
            return nil
        case .success(let r):
            guard connGen == connectionGen else { return r["sessionId"]?.string }
            let childId = r["sessionId"]?.string
            setProposal(id, proposalId, state: create ? "created" : "declined", childId: childId)
            if childId != nil { await reloadQuietly() }
            return childId
        }
    }

    /// Shows an answer at once, unless the stream already closed the card.
    func setProposal(_ id: String, _ pid: String, state: String, childId: String?) {
        guard let turns = details[id]?.turns, let i = turns.firstIndex(where: { $0.proposals?.contains { $0.id == pid } == true }),
              let j = turns[i].proposals?.firstIndex(where: { $0.id == pid }), turns[i].proposals![j].isPending else { return }
        details[id]?.turns?[i].proposals?[j].state = state
        if let childId { details[id]?.turns?[i].proposals?[j].childId = childId }
    }

    /// Changes one card's state only when it is still `from` (a later stream update always wins).
    func setPermission(_ id: String, _ pid: String, from: String, to state: String, forSession: Bool) {
        guard let turns = details[id]?.turns, let i = turns.firstIndex(where: { $0.permissions?.contains { $0.id == pid } == true }),
              let j = turns[i].permissions?.firstIndex(where: { $0.id == pid }) else { return }
        var p = turns[i].permissions![j]
        guard p.state == from else { return }
        p.state = state
        p.forSession = forSession ? true : nil
        details[id]?.turns?[i].permissions?[j] = p
    }

    public func stop(_ id: String) async {
        guard await act("stop", ["sessionId": .string(id)]) != nil else { return }
        details[id]?.status = "idle"
        details[id]?.statusNote = nil
        reconcileTerminalStatus(id, status: "idle")
        if let i = sessions.firstIndex(where: { $0.id == id }) {
            sessions[i].status = "idle"
            sessions[i].statusNote = nil
            publish()
        }
    }

    /// Resumes a restart-interrupted turn (`POST views/devstudio/resume`, Phase 1).
    @discardableResult
    public func resume(_ id: String) async -> Bool {
        guard let r = await act("resume", ["sessionId": .string(id)]) else { return false }
        if let s = try? AXJSON.decoder.decode(DevSession.self, from: JSONEncoder().encode(r["session"] ?? .null)) {
            details[id] = s
            reapplyLocalAskExpiry(id)
            upsert(s)
        } else {
            details[id]?.resumable = false
            details[id]?.status = "running"
            if let i = sessions.firstIndex(where: { $0.id == id }) {
                sessions[i].resumable = false
                sessions[i].status = "running"
            }
        }
        follow(id)
        Task { await loadAttention() }
        return true
    }

    /// Switches a usage-limited session to its suggested fallback model and continues the conversation.
    public func continueWithFallback(_ id: String, model: String) async {
        await send(id, prompt: "한도 대기를 해제하고 \(model) 모델로 이어서 진행해 주세요.", targets: [model], mode: "each", images: [])
        Task { await loadAttention() }
    }

    /// Fetches the unified Needs-You attention queue (`GET views/devstudio?attention=1`).
    public func loadAttention(host: String? = nil) async {
        guard let client = client() else { return }
        attentionGen += 1
        let gen = attentionGen
        var q = ["attention": "1"]
        if let host, !host.isEmpty { q["host"] = host }
        if let snap: DevAttentionSnapshot = try? await client.view("devstudio", query: q), gen == attentionGen {
            attention = snap
        }
    }

    /// Snoozes an attention item for `minutes` (optimistic update + rollback on server failure).
    public func snoozeAttention(_ item: DevAttentionItem, minutes: Int) async {
        let connGen = connectionGen
        let prevAttention = attention
        let until = Date.now.addingTimeInterval(Double(minutes) * 60)
        applyLocalAttentionChange(id: item.id, snoozedUntil: until, dismiss: false)
        guard await act("attention", ["op": .string("snooze"), "id": .string(item.id), "minutes": .number(Double(minutes)), "itemAt": .string(item.itemAtString)]) != nil else {
            if connGen == connectionGen { attention = prevAttention }
            return
        }
        guard connGen == connectionGen else { return }
        await loadAttention(host: hostFilter)
    }

    /// Restores a snoozed attention item back into the active queue (optimistic update + rollback on server failure).
    public func unsnoozeAttention(_ item: DevAttentionItem) async {
        let connGen = connectionGen
        let prevAttention = attention
        applyLocalAttentionUnsnooze(id: item.id)
        guard await act("attention", ["op": .string("unsnooze"), "id": .string(item.id)]) != nil else {
            if connGen == connectionGen { attention = prevAttention }
            return
        }
        guard connGen == connectionGen else { return }
        await loadAttention(host: hostFilter)
    }

    /// Dismisses an attention item until new activity arrives on that session (optimistic update + rollback on server failure).
    public func dismissAttention(_ item: DevAttentionItem) async {
        let connGen = connectionGen
        let prevAttention = attention
        applyLocalAttentionChange(id: item.id, snoozedUntil: nil, dismiss: true)
        guard await act("attention", ["op": .string("dismiss"), "id": .string(item.id), "itemAt": .string(item.itemAtString)]) != nil else {
            if connGen == connectionGen { attention = prevAttention }
            return
        }
        guard connGen == connectionGen else { return }
        await loadAttention(host: hostFilter)
    }

    func applyLocalAttentionChange(id: String, snoozedUntil: Date?, dismiss: Bool) {
        var snap = effectiveAttention
        guard let idx = snap.items.firstIndex(where: { $0.id == id }) else { return }
        var moved = snap.items.remove(at: idx)
        if !dismiss, let until = snoozedUntil {
            moved.snoozedUntil = until
            snap.snoozed.insert(moved, at: 0)
        }
        snap.counts = DevAttentionSnapshot.computeCounts(items: snap.items, snoozed: snap.snoozed)
        attention = snap
    }

    func applyLocalAttentionUnsnooze(id: String) {
        var snap = effectiveAttention
        guard let idx = snap.snoozed.firstIndex(where: { $0.id == id }) else { return }
        var restored = snap.snoozed.remove(at: idx)
        restored.snoozedUntil = nil
        snap.items.append(restored)
        snap.items.sort { ($0.kind.priority, -$0.at.timeIntervalSince1970, $0.id) < ($1.kind.priority, -$1.at.timeIntervalSince1970, $1.id) }
        snap.counts = DevAttentionSnapshot.computeCounts(items: snap.items, snoozed: snap.snoozed)
        attention = snap
    }

    /// Removes clean orphaned `.ax-worktrees/<slug>` folders under `repoPath` on `host`.
    public func pruneWorktrees(host: String, repoPath: String, force: Bool = false) async -> DevPruneWorktreesResult? {
        guard let r = await act("pruneWorktrees", ["host": .string(host), "repoPath": .string(repoPath), "force": .bool(force)]),
              let data = try? JSONEncoder().encode(r) else { return nil }
        return try? AXJSON.decoder.decode(DevPruneWorktreesResult.self, from: data)
    }

    /// Loads 7-day unified usage telemetry quietly so status bars and Dev tab rows show live limits and anomaly counts.
    public func loadSessionUsage() async {
        guard !loadingUsage, let client = client() else { return }
        sessionUsageGen += 1
        let gen = sessionUsageGen
        loadingUsage = true
        lastUsageRefreshAt = .now
        defer { if gen == sessionUsageGen { loadingUsage = false } }
        guard let raw: JSONValue = try? await client.view("usage", query: ["period": "7d"]) else { return }
        guard gen == sessionUsageGen else { return }
        let report = UsageReport(raw)
        let fetchedAt = Date.now
        lastUsageSnapshotFetchedAt = fetchedAt
        usageSnapshot = report
        usageReportsByPeriod["7d"] = report
        sessionUsage = report.sessionMap
        pruneStaleLiveRateLimits(against: report, now: fetchedAt)
        notifyLiveActivity()
    }

    /// Removes live SSE rate-limit readings that exceeded TTL, whose reset windows passed,
    /// or that have been superseded by a newer server snapshot (`report`).
    func pruneStaleLiveRateLimits(against report: UsageReport?, now: Date = .now) {
        let accounts = report?.byAccount ?? []
        let familyAccountTimes: [String: Date] = Dictionary(
            accounts.compactMap { row -> (String, Date)? in
                guard let t = row.lastReadingAt,
                      let family = UsageProviderFamily.of(vendor: row.vendor, providerId: row.providerId, account: row.account) else {
                    return nil
                }
                return ("\(family.rawValue):\(row.account.lowercased())", t)
            },
            uniquingKeysWith: max
        )
        let vendorAccountTimes: [String: Date] = Dictionary(
            accounts.compactMap { row -> (String, Date)? in
                guard let t = row.lastReadingAt else { return nil }
                return ("\(row.resolvedVendor.rawValue):\(row.account.lowercased())", t)
            },
            uniquingKeysWith: max
        )
        let accountsByFamily = Dictionary(grouping: accounts) { row in
            UsageProviderFamily.of(vendor: row.vendor, providerId: row.providerId, account: row.account)
        }
        let accountsByVendor = Dictionary(grouping: accounts) { $0.resolvedVendor }

        liveRateLimits = liveRateLimits.filter { _, reading in
            // Use `receivedAt` strictly as the 10-minute expiry anchor for undated SSE events.
            guard let ageAnchor = reading.at ?? reading.receivedAt else { return false }
            if now.timeIntervalSince(ageAnchor) > UsageChipsSnapshot.liveReadingMaxAgeSeconds {
                return false
            }
            let fiveExpired = reading.fiveHour?.resetsAtDate.map { $0 <= now } ?? false
            let sevenExpired = reading.sevenDay?.resetsAtDate.map { $0 <= now } ?? false
            if (reading.fiveHour != nil || reading.sevenDay != nil) && (reading.fiveHour == nil || fiveExpired) && (reading.sevenDay == nil || sevenExpired) {
                return false
            }
            let family = UsageProviderFamily.of(vendor: reading.rawVendor ?? reading.vendor.rawValue, account: reading.account)
            if let acct = reading.account?.trimmingCharacters(in: .whitespacesAndNewlines), !acct.isEmpty {
                let lowered = acct.lowercased()
                let serverAt = family.flatMap { familyAccountTimes["\($0.rawValue):\(lowered)"] }
                    ?? vendorAccountTimes["\(reading.vendor.rawValue):\(lowered)"]
                if let serverAt {
                    guard let readingAt = reading.at else { return false }
                    if serverAt >= readingAt { return false }
                }
            } else if let family,
                      let famAccounts = accountsByFamily[family],
                      Set(famAccounts.map { $0.account.lowercased() }).count == 1,
                      let soleAt = famAccounts.compactMap(\.lastReadingAt).max() {
                guard let readingAt = reading.at else { return false }
                if soleAt >= readingAt { return false }
            } else if family == nil,
                      let vendorAccounts = accountsByVendor[reading.vendor],
                      Set(vendorAccounts.map { $0.account.lowercased() }).count == 1,
                      let soleAt = vendorAccounts.compactMap(\.lastReadingAt).max() {
                guard let readingAt = reading.at else { return false }
                if soleAt >= readingAt { return false }
            }
            return true
        }
    }

    /// Quietly refreshes usage telemetry only if at least `minInterval` seconds elapsed since the last refresh (throttles Cmd-Tab storms).
    public func refreshUsageIfStale(minInterval: TimeInterval = 60) async {
        guard Date.now.timeIntervalSince(lastUsageRefreshAt) >= minInterval else { return }
        await loadSessionUsage()
    }

    /// Updates foreground/active state so background usage polling and SSE reconnect loops pause and resume cleanly.
    /// Pass `refreshIfStale: true` only when the caller does not separately refresh usage on resume.
    public func setAppActive(_ active: Bool, refreshIfStale: Bool = false) {
        let wasInactive = !isAppActive
        isAppActive = active
        if active {
            resumeActiveWaiters()
        }
        if refreshIfStale && active && wasInactive && Date.now.timeIntervalSince(lastUsageRefreshAt) > 180 {
            Task { [weak self] in await self?.loadSessionUsage() }
        }
    }

    private func runUsageRefreshLoop() async {
        while !Task.isCancelled {
            try? await Task.sleep(for: .seconds(180))
            guard !Task.isCancelled else { return }
            guard client() != nil else { usageRefreshTask = nil; return }
            guard isAppActive else { continue }
            await loadSessionUsage()
        }
    }

    /// Actively pings all hosts (local + devnodes) to refresh live latency, uptime, and health quietly (never sets `self.error`).
    /// Throttled to 60s for automatic calls unless `force == true` (manual button tap).
    public func pingHosts(force: Bool = false) async {
        guard !pingingHosts, let client = client() else { return }
        if !force, Date.now.timeIntervalSince(lastPingAt) < 60 { return }
        pingingHosts = true
        lastPingAt = .now
        defer { pingingHosts = false }
        if let r: JSONValue = try? await client.action("devstudio", "pingHosts", [:]),
           let raw = r["hosts"],
           let data = try? JSONEncoder().encode(raw),
           let fresh = try? AXJSON.decoder.decode([DevHost].self, from: data),
           !fresh.isEmpty {
            hosts = fresh
        }
    }

    /// Fetches all open `ask_owner` questions across hosts (`GET views/devstudio?asks=1`).
    /// Leniently ignores older servers that do not return an `asks` field.
    public func loadOpenAsks(host: String? = nil) async {
        guard let client = client() else { return }
        asksGen += 1
        let gen = asksGen
        let liveSince = askLiveSeq
        let cachedAtStart = cachedPendingAsks()
        let scopedHosts: Set<String>? = host.flatMap { raw in
            let set = Set(raw.split(separator: ",").map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty })
            return set.isEmpty ? nil : set
        }
        var q = ["asks": "1"]
        if let scopedHosts { q["host"] = scopedHosts.sorted().joined(separator: ",") }
        guard let resp: DevOpenAsksResponse = try? await client.view("devstudio", query: q),
              gen == asksGen else { return }
        if let list = resp.asks {
            applyAuthoritativeOpenAsks(list.filter(\.isPending), scopedHosts: scopedHosts, liveSince: liveSince, cachedAtStart: cachedAtStart)
        }
    }

    /// Every pending ask known locally (raw `openAsks`, `sessionAsks`, cached `details`, summary `latestAsk`/`waiting`), keyed by id.
    private func cachedPendingAsks() -> [String: DevOwnerAsk] {
        var out: [String: DevOwnerAsk] = [:]
        func add(_ a: DevOwnerAsk, sid: String?, host: String?) {
            guard a.isPending, !a.id.isEmpty, out[a.id] == nil else { return }
            var e = a
            if e.sessionId == nil { e.sessionId = sid }
            if e.host == nil { e.host = host }
            out[e.id] = e
        }
        func addWaiting(_ w: DevWaiting?, sid: String, host: String) {
            guard let w, w.isOwnerAsk, !w.id.isEmpty else { return }
            add(DevOwnerAsk(id: w.id, question: w.title, sessionId: sid, host: host, at: w.since), sid: sid, host: host)
        }
        for a in openAsks { add(a, sid: nil, host: nil) }
        for (sid, list) in sessionAsks {
            for a in list { add(a, sid: sid, host: nil) }
        }
        for (sid, d) in details {
            for a in d.ownerAsks ?? [] { add(a, sid: sid, host: d.host) }
            for t in d.turns ?? [] {
                for a in t.ownerAsks ?? [] { add(a, sid: sid, host: d.host) }
            }
            if let a = d.latestAsk { add(a, sid: sid, host: d.host) }
            addWaiting(d.waiting, sid: sid, host: d.host)
        }
        for s in sessions {
            if let a = s.latestAsk { add(a, sid: s.id, host: s.host) }
            addWaiting(s.waiting, sid: s.id, host: s.host)
        }
        return out
    }

    /// Applies a successful `?asks=1` answer as the source of truth for the hosts it covers (`scopedHosts`, or all when nil).
    /// - Asks of other hosts, offline hosts (the hub answers `[]` for them), and asks changed live after the request
    ///   started (`liveSince`) are kept as they are.
    /// - Every other ask that was pending locally when the request started (`cachedAtStart`) but is missing from the
    ///   answer is marked `expired` in all caches so it never resurrects as a ghost owner-ask card.
    func applyAuthoritativeOpenAsks(_ fresh: [DevOwnerAsk], scopedHosts: Set<String>?, liveSince: Int, cachedAtStart: [String: DevOwnerAsk]) {
        asksLoadedFromServer = true
        if let scopedHosts { asksLoadedHosts.formUnion(scopedHosts) } else { asksLoadedAllHosts = true }
        let offline = Set(hosts.filter { !$0.online }.map(\.id))
        func inScope(_ a: DevOwnerAsk) -> Bool {
            let h = askHost(a)
            if let h, offline.contains(h) { return false }
            guard let scopedHosts else { return true }
            guard let h else { return false }
            return scopedHosts.contains(h)
        }
        func touchedLive(_ id: String) -> Bool { (askLiveTouched[id] ?? Int.min) > liveSince }

        var next: [DevOwnerAsk] = []
        var nextIds = Set<String>()
        for a in fresh where !nextIds.contains(a.id) {
            if touchedLive(a.id) {
                // A live event after the request started wins: keep its pending copy, or drop it if it was settled.
                guard let live = openAsks.first(where: { $0.id == a.id }) else { continue }
                next.append(Self.preferRicherAsk(live, a))
            } else {
                next.append(a)
            }
            nextIds.insert(a.id)
        }
        // Keep other/offline hosts' asks, asks changed live since the request started, and asks first seen after it
        // started (e.g. a brand-new ask from a summary): the older snapshot cannot speak for them yet.
        for a in openAsks where !nextIds.contains(a.id) && a.isPending
            && (!inScope(a) || touchedLive(a.id) || cachedAtStart[a.id] == nil) {
            next.append(a)
            nextIds.insert(a.id)
        }

        let revived = locallyExpiredAskIds.intersection(nextIds)
        if !revived.isEmpty {
            locallyExpiredAskIds.subtract(revived)
            setCachedAskState(revived, from: "expired", to: "pending")
        }
        openAsks = next

        let stale = Set(cachedAtStart.values.filter { !nextIds.contains($0.id) && !touchedLive($0.id) && inScope($0) }.map(\.id))
        if !stale.isEmpty { expireStaleAsks(stale, cachedAtStart: cachedAtStart) }

        // Keep routed child asks cached for currently loaded coordinator details so they show inline.
        for ask in openAsks {
            if let pid = ask.parentSessionId, pid != ask.sessionId, details[pid] != nil {
                upsertSessionAsk(ask, for: pid)
            }
        }
        // Live marks at or before this request's start can no longer matter to any newer in-flight request.
        askLiveTouched = askLiveTouched.filter { $0.value > liveSince }
    }

    /// Marks `stale` asks `expired` in every cache and clears summary `latestAsk`/`waiting`/`openAsks` that still point at them.
    private func expireStaleAsks(_ stale: Set<String>, cachedAtStart: [String: DevOwnerAsk]) {
        locallyExpiredAskIds.formUnion(stale)
        setCachedAskState(stale, from: "pending", to: "expired")

        var affected = Set<String>()
        for id in stale {
            guard let a = cachedAtStart[id] else { continue }
            if let sid = a.sessionId { affected.insert(sid) }
            if let pid = a.parentSessionId { affected.insert(pid) }
        }
        func reconcile(_ row: inout DevSession) -> Bool {
            var changed = false
            if let la = row.latestAsk, stale.contains(la.id) { row.latestAsk = nil; changed = true }
            if let w = row.waiting, w.isOwnerAsk, stale.contains(w.id) { row.waiting = nil; changed = true }
            guard changed || affected.contains(row.id) else { return false }
            let remaining = rawOpenAsks(for: row.id)
            if let cur = row.openAsks, cur > remaining.count {
                row.openAsks = remaining.isEmpty ? nil : remaining.count
                changed = true
            }
            if row.latestAsk == nil, let first = remaining.first { row.latestAsk = first; changed = true }
            return changed
        }
        var rowsChanged = false
        for i in sessions.indices {
            var row = sessions[i]
            if reconcile(&row) { sessions[i] = row; rowsChanged = true }
        }
        for sid in Array(details.keys) {
            guard var d = details[sid] else { continue }
            if reconcile(&d) { details[sid] = d }
        }
        if rowsChanged { publish() }
    }

    /// Answers an agent's `ask_owner` question card (`ax agent ask` / MCP `ask_owner`).
    /// Sends `choice` when tapping an option or `text` for free-text (with legacy `answer` fallback for older servers).
    @discardableResult
    public func answerAsk(_ sessionId: String? = nil, askId: String, choice: String? = nil, text: String? = nil) async -> Bool {
        let trimmedChoice = choice?.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedText = text?.trimmingCharacters(in: .whitespacesAndNewlines)
        let effectiveChoice = (trimmedChoice?.isEmpty == false) ? trimmedChoice : nil
        let effectiveText = (trimmedText?.isEmpty == false) ? trimmedText : nil
        guard let effectiveAnswer = effectiveChoice ?? effectiveText, !answeringAskIds.contains(askId) else { return false }
        answeringAskIds.insert(askId)
        defer { answeringAskIds.remove(askId) }
        let prevError = error
        lastAskError = nil
        var body: [String: JSONValue] = ["askId": .string(askId)]
        if let sid = sessionId?.trimmingCharacters(in: .whitespacesAndNewlines), !sid.isEmpty {
            body["sessionId"] = .string(sid)
        }
        if let effectiveChoice {
            body["choice"] = .string(effectiveChoice)
            body["answer"] = .string(effectiveChoice)
        } else if let effectiveText {
            body["text"] = .string(effectiveText)
            body["answer"] = .string(effectiveText)
        }
        let r = await act("answerAsk", body)
        if let r {
            let returnedAsk: DevOwnerAsk? = r["ask"].flatMap { v in
                (try? JSONEncoder().encode(v)).flatMap { try? AXJSON.decoder.decode(DevOwnerAsk.self, from: $0) }
            }
            let targetSessionId = r["sessionId"]?.string ?? returnedAsk?.sessionId ?? sessionId ?? ""
            applyAnsweredAskLocally(
                targetSessionId,
                askId: askId,
                answer: returnedAsk?.resolvedAnswer ?? effectiveAnswer,
                choice: returnedAsk?.choice ?? effectiveChoice,
                answeredAt: returnedAsk?.answeredAt ?? .now,
                returnedAsk: returnedAsk
            )
            async let a: () = loadAttention(host: hostFilter)
            async let o: () = loadOpenAsks(host: hostFilter)
            _ = await (a, o)
            return true
        } else {
            lastAskError = error
            // Card surfaces failure via toast; restore any prior list-level error instead of wiping unrelated errors.
            error = prevError
            return false
        }
    }

    /// Backward-compatible overload for free-text / direct answer callers.
    @discardableResult
    public func answerAsk(_ sessionId: String, askId: String, answer: String) async -> Bool {
        await answerAsk(sessionId, askId: askId, choice: nil, text: answer)
    }

    /// Applies a confirmed `owner_ask` answer to local session state immediately (including routed coordinator cards).
    func applyAnsweredAskLocally(
        _ sessionId: String,
        askId: String,
        answer: String,
        choice: String? = nil,
        answeredAt: Date = .now,
        returnedAsk: DevOwnerAsk? = nil
    ) {
        let existingOpen = openAsks.first(where: { $0.id == askId })
        markAskLive(askId)
        locallyExpiredAskIds.remove(askId)
        openAsks.removeAll { $0.id == askId }

        var affectedIds = Set<String>()
        if !sessionId.isEmpty { affectedIds.insert(sessionId) }
        if let s = returnedAsk?.sessionId, !s.isEmpty { affectedIds.insert(s) }
        if let p = returnedAsk?.parentSessionId, !p.isEmpty { affectedIds.insert(p) }
        if let s = existingOpen?.sessionId, !s.isEmpty { affectedIds.insert(s) }
        if let p = existingOpen?.parentSessionId, !p.isEmpty { affectedIds.insert(p) }

        for (sid, list) in sessionAsks {
            if let idx = list.firstIndex(where: { $0.id == askId }) {
                affectedIds.insert(sid)
                var updated = returnedAsk.map { Self.preferRicherAsk(list[idx], $0) } ?? list[idx]
                updated.state = "answered"
                updated.answer = answer
                if let choice { updated.choice = choice }
                updated.answeredAt = answeredAt
                sessionAsks[sid]?[idx] = updated
            }
        }
        // If a session (or coordinator) had this ask outside its loaded turns (e.g. routed child ask or latestAsk),
        // record the settled card in `sessionAsks` so it collapses cleanly with the chosen answer instead of vanishing.
        let fallbackAsk = returnedAsk ?? existingOpen
            ?? details[sessionId]?.latestAsk.flatMap { $0.id == askId ? $0 : nil }
            ?? sessions.first(where: { $0.latestAsk?.id == askId })?.latestAsk
        if let base = fallbackAsk {
            var settled = base
            settled.state = "answered"
            settled.answer = answer
            if let choice { settled.choice = choice }
            settled.answeredAt = answeredAt
            for targetId in Set([settled.parentSessionId, settled.sessionId, sessionId.isEmpty ? nil : sessionId].compactMap { $0 }) where details[targetId] != nil {
                let inTurns = (details[targetId]?.turns ?? []).contains { $0.ownerAsks?.contains(where: { $0.id == askId }) == true }
                if !inTurns { upsertSessionAsk(settled, for: targetId) }
            }
        }

        for sid in Array(details.keys) {
            if let turns = details[sid]?.turns {
                for ti in turns.indices {
                    if let ai = turns[ti].ownerAsks?.firstIndex(where: { $0.id == askId }) {
                        affectedIds.insert(sid)
                        details[sid]?.turns?[ti].ownerAsks?[ai].state = "answered"
                        details[sid]?.turns?[ti].ownerAsks?[ai].answer = answer
                        if let choice { details[sid]?.turns?[ti].ownerAsks?[ai].choice = choice }
                        details[sid]?.turns?[ti].ownerAsks?[ai].answeredAt = answeredAt
                    }
                }
            }
            if let oa = details[sid]?.ownerAsks, let ai = oa.firstIndex(where: { $0.id == askId }) {
                affectedIds.insert(sid)
                details[sid]?.ownerAsks?[ai].state = "answered"
                details[sid]?.ownerAsks?[ai].answer = answer
                if let choice { details[sid]?.ownerAsks?[ai].choice = choice }
                details[sid]?.ownerAsks?[ai].answeredAt = answeredAt
            }
        }

        for s in sessions where s.latestAsk?.id == askId || s.waiting?.id == askId {
            affectedIds.insert(s.id)
        }
        for sid in affectedIds {
            clearWaiting(sid, askId)
            if details[sid]?.latestAsk?.id == askId { details[sid]?.latestAsk = nil }
            if let n = details[sid]?.openAsks, n > 0 { details[sid]?.openAsks = n > 1 ? n - 1 : nil }
            if let idx = sessions.firstIndex(where: { $0.id == sid }) {
                if sessions[idx].latestAsk?.id == askId { sessions[idx].latestAsk = nil }
                if let n = sessions[idx].openAsks, n > 0 { sessions[idx].openAsks = n > 1 ? n - 1 : nil }
            }
        }
        if !affectedIds.isEmpty { publish() }
    }

    /// Immediately re-establishes SSE streams and refreshes hosts, attention, and usage after iOS background resume (Tailscale resilience).
    public func reconnectOnForeground() async {
        setAppActive(true)
        reconnectGen += 1
        let gen = reconnectGen
        listStreamId = nil
        listStream?.cancel()
        listStream = nil
        for id in Array(sessionStreams.keys) {
            sessionStreamIds[id] = nil
            sessionStreams[id]?.cancel()
            sessionStreams[id] = nil
        }
        // Re-arm SSE streams and refresh list, attention, asks, usage, and host pings in parallel so slow pings never block live streams.
        if client() != nil {
            startListStream()
            if usageRefreshTask == nil {
                usageRefreshTask = Task { [weak self] in await self?.runUsageRefreshLoop() }
            }
            for id in openedOrder where details[id] != nil { follow(id, reconnecting: true) }
        }
        async let r: () = reload()
        async let a: () = loadAttention(host: hostFilter)
        async let o: () = loadOpenAsks(host: hostFilter)
        async let u: () = loadSessionUsage()
        async let p: () = pingHosts(force: false)
        _ = await (r, a, o, u, p)
        guard gen == reconnectGen else { return }
        if listStream == nil, client() != nil {
            startListStream()
        }
        if usageRefreshTask == nil, client() != nil {
            usageRefreshTask = Task { [weak self] in await self?.runUsageRefreshLoop() }
        }
    }

    /// Re-establishes live SSE streams immediately when the transport URL changes (e.g. Tailscale <-> Cloud Relay)
    /// while preserving cached sessions, details, and annotations for the same device/server.
    private func reconnectStreamsForTransportSwitch() {
        listStreamId = nil
        listStream?.cancel()
        listStream = nil
        for id in Array(sessionStreams.keys) {
            sessionStreamIds[id] = nil
            sessionStreams[id]?.cancel()
            sessionStreams[id] = nil
        }
        guard client() != nil else { return }
        startListStream()
        if usageRefreshTask == nil {
            usageRefreshTask = Task { [weak self] in await self?.runUsageRefreshLoop() }
        }
        for id in openedOrder where details[id] != nil { follow(id, reconnecting: true) }
    }

    /// Synchronizes `DevStore` with the active `ServerConfig` (`baseURL`, `deviceId`, `token`).
    /// - Full server/account change (`deviceId` or `token` changed, or `nil`): disconnects and wipes server-scoped caches.
    /// - Transport switch (`baseURL` changed while `deviceId` and `token` stay identical): preserves caches and immediately reconnects SSE.
    @discardableResult
    public func syncConnection(config: ServerConfig?) -> Bool {
        let next = config.map { ConnectionIdentity(baseURL: $0.baseURL, deviceId: $0.deviceId, token: $0.token) }
        if !hasInitializedUsageToken {
            hasInitializedUsageToken = true
            lastUsageChipsToken = config?.token
            lastConnectionIdentity = next
            if let cfg = config {
                if usesScopedListCache {
                    DevWorkspaceLayoutStore.shared.setScope(AppStore.cacheScope(cfg))
                }
                if diffAnnotations.isEmpty { loadScopedAnnotationsFromDisk() }
                return true
            } else {
                disconnect()
                return false
            }
        }
        guard next != lastConnectionIdentity else { return false }
        let prev = lastConnectionIdentity
        lastConnectionIdentity = next
        lastUsageChipsToken = config?.token

        guard let cfg = config else {
            disconnect()
            return false
        }
        if usesScopedListCache {
            DevWorkspaceLayoutStore.shared.setScope(AppStore.cacheScope(cfg))
        }
        let isTransportOnlySwitch = prev != nil
            && prev?.deviceId == cfg.deviceId
            && !cfg.deviceId.isEmpty
            && prev?.token == cfg.token
            && prev?.baseURL != cfg.baseURL
        if isTransportOnlySwitch {
            reconnectStreamsForTransportSwitch()
            return true
        }
        disconnect()
        loadScopedAnnotationsFromDisk()
        return true
    }

    /// True while a shared 60-second usage-chips polling loop is currently active (exposed for unit tests).
    internal var isUsageChipsPollingActive: Bool {
        guard let task = usageChipsPollTask else { return false }
        return !task.isCancelled
    }

    private func startUsageChipsPollingTask(triggerImmediate: Bool = true) {
        usageChipsPollTask?.cancel()
        usageChipsPollTask = Task { [weak self] in
            if triggerImmediate {
                guard let self else { return }
                await self.loadUsageChips(force: false)
            }
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(60))
                guard !Task.isCancelled, let self else { break }
                guard self.isAppActive else { continue }
                await self.loadUsageChips(force: false)
            }
        }
    }

    /// Tracks `(baseURL, deviceId, token)` when `client()` is available (or falls back to `token` alone in nil-client tests):
    /// - Switching transport URL for the same `(deviceId, token)` reconnects SSE immediately without wiping caches.
    /// - Switching token/device or unpairing resets all server-scoped state.
    /// Returns `true` when the connection changed to a non-nil target so callers can pass `force: changed`.
    @discardableResult
    public func resetUsageChipsStateIfTokenChanged(_ token: String?) -> Bool {
        if let cfg = client()?.config, (token == nil || token == cfg.token) {
            return syncConnection(config: token == nil ? nil : cfg)
        }
        if !hasInitializedUsageToken {
            hasInitializedUsageToken = true
            lastUsageChipsToken = token
            if token == nil {
                lastConnectionIdentity = nil
                disconnect()
            }
            return token != nil
        }
        guard token != lastUsageChipsToken else { return false }
        lastUsageChipsToken = token
        lastConnectionIdentity = nil
        disconnect()
        return token != nil
    }

    /// Clears all cached usage state (`dailyUsageSnapshot`, `liveRateLimits`, and 7d `usageSnapshot`/`sessionUsage`)
    /// when switching server/token or unpairing. Restarts the shared 60s polling loop if observers remain mounted.
    public func resetUsageChipsState() {
        usageChipsGen += 1
        sessionUsageGen += 1
        usageChipsPollTask?.cancel()
        usageChipsPollTask = nil
        dailyUsageSnapshot = nil
        usageSnapshot = nil
        usageReportsByPeriod = [:]
        cachedPurposeLabels = [:]
        sessionUsage = [:]
        liveRateLimits = [:]
        usageUpdatedAt = nil
        usageRefreshError = nil
        refreshingUsage = false
        loadingUsage = false
        lastUsageRefreshAt = .distantPast
        lastUsageSnapshotFetchedAt = .distantPast
        lastUsageChipsFetchAt = .distantPast
        lastUsageChipsAttemptAt = .distantPast
        lastSseUsageChipsRefreshAt = .distantPast
        if usageChipsPollObservers > 0, client() != nil {
            startUsageChipsPollingTask()
        }
    }

    /// Shares a single 60-second `views/usage?period=day` polling loop across all mounted `UsageChipsBar` instances.
    public func retainUsageChipsPolling(triggerImmediate: Bool = true) {
        usageChipsPollObservers += 1
        if usageChipsPollTask == nil || usageChipsPollTask?.isCancelled == true {
            startUsageChipsPollingTask(triggerImmediate: triggerImmediate)
        } else if triggerImmediate {
            Task { [weak self] in await self?.loadUsageChips(force: false) }
        }
    }

    public func releaseUsageChipsPolling() {
        usageChipsPollObservers = max(0, usageChipsPollObservers - 1)
        if usageChipsPollObservers == 0 {
            usageChipsPollTask?.cancel()
            usageChipsPollTask = nil
        }
    }

    private func applyDailyUsageReport(_ report: UsageReport, at now: Date) {
        dailyUsageSnapshot = report
        usageReportsByPeriod["day"] = report
        pruneStaleLiveRateLimits(against: report, now: now)
        lastUsageChipsFetchAt = now
        lastUsageChipsAttemptAt = now
        usageUpdatedAt = now
        usageRefreshError = nil
        notifyLiveActivity()
    }

    /// Returns the best cached `UsageReport` for `period` so `UsageScreen` renders immediately without a blank spinner.
    public func cachedUsageReport(for period: String) -> UsageReport? {
        if let hit = usageReportsByPeriod[period] { return hit }
        if period == "day" { return dailyUsageSnapshot }
        if period == "7d" { return usageSnapshot }
        return nil
    }

    /// Stores a fetched `UsageReport` in the per-period cache (and keeps daily/7d snapshots and sessionUsage in sync).
    public func cacheUsageReport(_ report: UsageReport, for period: String, now: Date = .now) {
        usageReportsByPeriod[period] = report
        if period == "day" {
            ingestDailyUsageReport(report, now: now)
        } else if period == "7d" {
            // Bump sessionUsageGen so any older in-flight loadSessionUsage() cannot overwrite this newer 7d report.
            sessionUsageGen += 1
            loadingUsage = false
            lastUsageRefreshAt = now
            lastUsageSnapshotFetchedAt = now
            usageSnapshot = report
            sessionUsage = report.sessionMap
            pruneStaleLiveRateLimits(against: report, now: now)
        }
    }

    /// Caches `views/models` purpose labels for reuse across `UsageScreen` presentations.
    public func cachePurposeLabels(_ labels: [String: String]) {
        guard !labels.isEmpty else { return }
        cachedPurposeLabels = labels
    }

    /// Forces a fresh model catalog & purpose-label reload from the daemon (`views/devstudio` + `views/models`).
    public func refreshModels() async {
        guard let client = client() else { return }
        async let listReload: () = reload()
        async let modelView: JSONValue? = try? client.view("models", query: ["fresh": "1"])
        let (_, m) = await (listReload, modelView)
        if let m {
            var map: [String: String] = [:]
            for p in m["purposes"]?.array ?? [] {
                if let k = p["prefix"]?.string, let l = p["label"]?.string { map[k] = l }
            }
            if !map.isEmpty { cachedPurposeLabels = map }
        }
    }

    /// Ingests an already-fetched daily `views/usage?period=day` report (e.g. from UsageScreen) to avoid duplicate requests.
    /// Bumps `usageChipsGen` so any older in-flight `loadUsageChips` request cannot overwrite this newer snapshot or set an error.
    public func ingestDailyUsageReport(_ report: UsageReport, now: Date = .now) {
        usageChipsGen += 1
        refreshingUsage = false
        applyDailyUsageReport(report, at: now)
    }

    /// Loads today's usage & account rate-limit windows (`GET views/usage?period=day`) for per-provider usage chips.
    /// Keeps the last snapshot on failure and records `usageRefreshError` so offline/stale state is shown honestly.
    public func loadUsageChips(force: Bool = false) async {
        guard let client = client() else { return }
        if !force {
            if refreshingUsage { return }
            if Date.now.timeIntervalSince(lastUsageChipsFetchAt) < 15 { return }
            // Also throttle repeated failed attempts (5s) so tab switches / focus changes don't hammer a failing server.
            if Date.now.timeIntervalSince(lastUsageChipsAttemptAt) < 5 { return }
        }
        usageChipsGen += 1
        let gen = usageChipsGen
        lastUsageChipsAttemptAt = Date.now
        refreshingUsage = true
        defer { if gen == usageChipsGen { refreshingUsage = false } }
        do {
            let query: [String: String] = force ? ["period": "day", "fresh": "1"] : ["period": "day"]
            let raw: JSONValue = try await client.view("usage", query: query)
            guard gen == usageChipsGen else { return }
            applyDailyUsageReport(UsageReport(raw), at: Date.now)
        } catch where error is CancellationError || Task.isCancelled || (error as? URLError)?.code == .cancelled {
            // View disappeared, tab changed, or task cancelled; keep existing freshness untouched.
        } catch {
            if gen == usageChipsGen {
                usageRefreshError = Self.localizedUsageErrorMessage(error)
            }
        }
    }

    private static func localizedUsageErrorMessage(_ error: Error) -> String {
        if let api = error as? APIError, let desc = api.errorDescription, !desc.isEmpty {
            return desc
        }
        if let urlErr = error as? URLError {
            switch urlErr.code {
            case .notConnectedToInternet, .networkConnectionLost, .dataNotAllowed:
                return "네트워크 연결을 확인해 주세요."
            case .timedOut:
                return "서버 응답이 지연되고 있어요."
            case .cannotConnectToHost, .cannotFindHost:
                return "서버에 연결할 수 없어요."
            default:
                return "네트워크 오류가 발생했어요. 잠시 후 다시 시도해 주세요."
            }
        }
        return "사용량 정보를 불러오지 못했어요. 잠시 후 다시 시도해 주세요."
    }

    /// Applies a live `rate_limit` SSE event from Dev Studio and schedules a debounced daily usage refresh.
    public func applyLiveRateLimit(_ reading: DevLiveRateLimitReading, now: Date = .now) {
        // Ignore already-expired SSE replays so they never pollute `liveRateLimits` or stamp `usageUpdatedAt`.
        if let ts = reading.at, now.timeIntervalSince(ts) > UsageChipsSnapshot.liveReadingMaxAgeSeconds {
            return
        }
        var stamped = reading
        if let explicitAt = stamped.at {
            // Clamp slightly fast server clocks to `now` at storage time so a future timestamp cannot reject subsequent normal events.
            stamped.at = min(explicitAt, now)
        }
        stamped.receivedAt = now
        // Guard against out-of-order replay across SSE streams; allow an undated live reading to supersede
        // a dated reading once it is >60s old so live updates are never stalled for the full 10-minute TTL.
        if let prev = liveRateLimits[stamped.key] {
            if let prevAt = prev.at {
                if let newAt = stamped.at {
                    guard newAt >= prevAt else { return }
                } else {
                    guard now.timeIntervalSince(prevAt) > 60 else { return }
                }
            }
        }
        liveRateLimits[stamped.key] = stamped
        notifyLiveActivity()
        // Only advance `usageUpdatedAt` when the SSE event carries an explicit timestamp and server polling is healthy.
        if usageRefreshError == nil, let ts = stamped.at {
            if let prev = usageUpdatedAt {
                if ts > prev { usageUpdatedAt = ts }
            } else {
                usageUpdatedAt = ts
            }
        }
        if isAppActive && usageChipsPollObservers > 0 && !refreshingUsage
            && now.timeIntervalSince(lastSseUsageChipsRefreshAt) > 45 {
            lastSseUsageChipsRefreshAt = now
            Task { [weak self] in await self?.loadUsageChips(force: false) }
        }
        // Debounced refresh of full 7d views/usage while active so burn-rate & forecasts stay aligned without background flooding.
        if isAppActive && !loadingUsage && now.timeIntervalSince(lastUsageRefreshAt) > 45 {
            lastUsageRefreshAt = now
            Task { [weak self] in await self?.loadSessionUsage() }
        }
    }

    /// Alias retained for internal callers; delegates to the unified `pruneStaleLiveRateLimits`.
    func pruneLiveRateLimits(against report: UsageReport, now: Date) {
        pruneStaleLiveRateLimits(against: report, now: now)
    }
    public func rename(_ id: String, title: String) async { await act("rename", ["sessionId": .string(id), "title": .string(title)]); await reloadQuietly() }
    @discardableResult
    public func delete(_ id: String) async -> Bool {
        guard await act("delete", ["sessionId": .string(id)]) != nil else { return false }
        let removedRow = sessions.first(where: { $0.id == id })
        let removedSource = removedRow?.source ?? details[id]?.source
        stopFollowing(id)
        lastEventIds[id] = nil
        openedOrder.removeAll { $0 == id }
        detailsOrder.removeAll { $0 == id }
        diffsOrder.removeAll { $0 == id }
        prsOrder.removeAll { $0 == id }
        sessions.removeAll { $0.id == id }
        details[id] = nil
        sessionAsks[id] = nil
        openAsks.removeAll { $0.sessionId == id }
        diffs[id] = nil
        prs[id] = nil
        diffAnnotations[id] = nil
        persistAnnotations()
        composerDraftText.removeValue(forKey: id)
        composerDraftFiles.removeValue(forKey: id)
        composerDraftSelection.removeValue(forKey: id)
        draftTextOrder.removeAll { $0 == id }
        draftFilesOrder.removeAll { $0 == id }
        draftSelectionOrder.removeAll { $0 == id }
        pendingInjections.removeValue(forKey: id)
        if removedRow != nil { total = max(0, total - 1) }
        if let src = removedSource, let c = counts[src], c > 0 { counts[src] = c - 1 }
        if var snap = attention {
            snap.items.removeAll { $0.sessionId == id }
            snap.snoozed.removeAll { $0.sessionId == id }
            snap.counts = DevAttentionSnapshot.computeCounts(items: snap.items, snoozed: snap.snoozed)
            attention = snap
        }
        publish()
        return true
    }
    public func invite(_ id: String, model: String) async {
        let connGen = connectionGen
        let addedToDetail = (details[id]?.participants.contains(model) == false)
        let rowIdx = sessions.firstIndex(where: { $0.id == id })
        let addedToRow = rowIdx.map { !sessions[$0].participants.contains(model) } ?? false
        if addedToDetail { details[id]?.participants.append(model) }
        if addedToRow, let idx = rowIdx { sessions[idx].participants.append(model) }
        guard await act("invite", ["sessionId": .string(id), "model": .string(model)]) != nil else {
            if connGen == connectionGen {
                if addedToDetail { details[id]?.participants.removeAll { $0 == model } }
                if addedToRow, let idx = sessions.firstIndex(where: { $0.id == id }) {
                    sessions[idx].participants.removeAll { $0 == model }
                }
            }
            return
        }
    }
    public func uninvite(_ id: String, model: String) async {
        let connGen = connectionGen
        let prevDetailParticipants = details[id]?.participants
        let prevRowParticipants = sessions.first(where: { $0.id == id })?.participants
        details[id]?.participants.removeAll { $0 == model }
        if let idx = sessions.firstIndex(where: { $0.id == id }) {
            sessions[idx].participants.removeAll { $0 == model }
        }
        guard await act("uninvite", ["sessionId": .string(id), "model": .string(model)]) != nil else {
            if connGen == connectionGen {
                if let prevDetailParticipants, details[id] != nil {
                    details[id]?.participants = prevDetailParticipants
                }
                if let prevRowParticipants, let idx = sessions.firstIndex(where: { $0.id == id }) {
                    sessions[idx].participants = prevRowParticipants
                }
            }
            return
        }
    }
    @discardableResult
    public func review(_ id: String, reviewer: String, focus: String) async -> Bool {
        guard await act("review", ["sessionId": .string(id), "reviewerModel": .string(reviewer), "focus": .string(focus)]) != nil else { return false }
        follow(id)
        return true
    }
    public func applyReview(_ id: String, turnId: String) async {
        await act("applyReview", ["sessionId": .string(id), "reviewTurnId": .string(turnId)])
        follow(id)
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

    /// Uploads all draft attachments with up to 3-way concurrency, preserving original order.
    /// A partial upload must never be treated as a complete message attachment set.
    public func attachAllWithResults(_ files: [DevDraftAttachment]) async -> [(file: DevDraftAttachment, result: DevAttachResult)]? {
        guard !files.isEmpty else { return [] }
        error = nil
        guard let client = client() else { return nil }
        let maxConcurrency = 3
        do {
            let ordered: [(file: DevDraftAttachment, result: DevAttachResult)] = try await withThrowingTaskGroup(of: (Int, DevDraftAttachment, DevAttachResult).self) { group in
                var nextIndex = 0
                var slots: [(DevDraftAttachment, DevAttachResult)?] = Array(repeating: nil, count: files.count)

                func enqueue(_ idx: Int) {
                    let file = files[idx]
                    group.addTask {
                        try Task.checkCancellation()
                        let res: DevAttachResult = try await client.upload("dev/attach", data: file.data, contentType: file.contentType, fileName: file.name)
                        return (idx, file, res)
                    }
                }

                let initial = min(maxConcurrency, files.count)
                while nextIndex < initial {
                    enqueue(nextIndex)
                    nextIndex += 1
                }
                do {
                    while let (idx, file, res) = try await group.next() {
                        slots[idx] = (file, res)
                        if nextIndex < files.count {
                            enqueue(nextIndex)
                            nextIndex += 1
                        }
                    }
                } catch {
                    group.cancelAll()
                    throw error
                }
                return slots.compactMap { $0 }
            }
            return Task.isCancelled ? nil : ordered
        } catch is CancellationError {
            return nil
        } catch {
            self.error = error.localizedDescription
            return nil
        }
    }

    /// A partial upload must never be treated as a complete message attachment set.
    public func attachAll(_ files: [DevDraftAttachment]) async -> [String]? {
        guard let uploaded = await attachAllWithResults(files) else { return nil }
        return uploaded.map(\.result.id)
    }

    public func attach(_ data: Data, name: String, contentType: String) async -> DevAttachResult? {
        guard let client = client() else { return nil }
        do { return try await client.upload("dev/attach", data: data, contentType: contentType, fileName: name) }
        catch { self.error = error.localizedDescription; return nil }
    }

    public func loadPRs(session id: String) async {
        guard let client = client() else { return }
        let connGen = connectionGen
        let gen = nextRequestSeq()
        prLoadGen[id] = gen
        guard let r: DevPRList = try? await client.view("devprs", query: ["session": id]),
              connGen == connectionGen, prLoadGen[id] == gen else { return }
        cachePRs(r.prs, for: id)
    }

    public func loadPRs(host: String, repo: String) async -> [DevPR] {
        guard let client = client(), let r: DevPRList = try? await client.view("devprs", query: ["host": host, "repo": repo]) else { return [] }
        return r.prs
    }

    public func loadDiff(_ id: String) async {
        guard let client = client() else { return }
        let connGen = connectionGen
        let gen = nextRequestSeq()
        diffLoadGen[id] = gen
        guard let d: DevDiff = try? await client.view("devstudio", query: ["diff": id]),
              connGen == connectionGen, diffLoadGen[id] == gen else { return }
        cacheDiff(d, for: id)
    }

    // MARK: - #5 Inline Diff Annotations

    public func annotations(for sessionId: String) -> [DiffAnnotation] {
        diffAnnotations[sessionId] ?? []
    }

    public func unresolvedAnnotations(for sessionId: String) -> [DiffAnnotation] {
        annotations(for: sessionId).filter { !$0.resolved }
    }

    public func unsentAnnotations(for sessionId: String) -> [DiffAnnotation] {
        annotations(for: sessionId).filter { !$0.resolved && !$0.sent }
    }

    public func addAnnotation(_ annotation: DiffAnnotation, to sessionId: String) {
        var list = diffAnnotations[sessionId] ?? []
        list.append(annotation)
        diffAnnotations[sessionId] = list
        persistAnnotations()
    }

    public func updateAnnotation(_ id: String, in sessionId: String, comment: String) {
        guard var list = diffAnnotations[sessionId], let i = list.firstIndex(where: { $0.id == id }) else { return }
        list[i].comment = comment
        list[i].sent = false
        diffAnnotations[sessionId] = list
        persistAnnotations()
    }

    public func toggleResolveAnnotation(_ id: String, in sessionId: String) {
        guard var list = diffAnnotations[sessionId], let i = list.firstIndex(where: { $0.id == id }) else { return }
        list[i].resolved.toggle()
        diffAnnotations[sessionId] = list
        persistAnnotations()
    }

    public func resolveAllAnnotations(for sessionId: String) {
        guard var list = diffAnnotations[sessionId] else { return }
        for i in list.indices { list[i].resolved = true }
        diffAnnotations[sessionId] = list
        persistAnnotations()
    }

    public func clearAnnotations(for sessionId: String) {
        diffAnnotations[sessionId] = nil
        persistAnnotations()
    }

    public func removeAnnotation(_ id: String, in sessionId: String) {
        guard var list = diffAnnotations[sessionId] else { return }
        list.removeAll { $0.id == id }
        diffAnnotations[sessionId] = list.isEmpty ? nil : list
        persistAnnotations()
    }

    @discardableResult
    public func sendDiffAnnotations(_ sessionId: String, targets: [String] = [], extraNote: String? = nil, includeSent: Bool = false) async -> Bool {
        let toSend = includeSent ? unresolvedAnnotations(for: sessionId) : unsentAnnotations(for: sessionId)
        let batch = DiffAnnotationFormatter.formatBatch(toSend, extraNote: extraNote, includeSent: includeSent)
        guard !batch.isEmpty else { return false }
        // Snapshot (id -> comment) before awaiting so mid-flight edits are not falsely marked sent.
        let sentSnapshot = Dictionary(toSend.map { ($0.id, $0.comment) }, uniquingKeysWith: { _, last in last })
        let ok = await send(sessionId, prompt: batch, targets: targets, mode: "each", images: [])
        guard ok else { return false }
        if var list = diffAnnotations[sessionId] {
            for i in list.indices where sentSnapshot[list[i].id] == list[i].comment {
                list[i].sent = true
            }
            diffAnnotations[sessionId] = list
            persistAnnotations()
        }
        return true
    }

    // MARK: - #5 Git Commit / Push / PR / CI Loop

    public func gitDraft(_ sessionId: String, kind: String) async -> DevGitDraft? {
        guard let r = await act("gitDraft", ["sessionId": .string(sessionId), "kind": .string(kind)]),
              let draftVal = r["draft"],
              let data = try? JSONEncoder().encode(draftVal) else { return nil }
        return try? AXJSON.decoder.decode(DevGitDraft.self, from: data)
    }

    public func gitCommit(_ sessionId: String, message: String, stageAll: Bool = true, files: [String]? = nil) async -> DevGitCommitResult? {
        var body: [String: JSONValue] = [
            "sessionId": .string(sessionId),
            "message": .string(message),
            "stageAll": .bool(stageAll),
        ]
        if let files, !files.isEmpty { body["files"] = .array(files.map { .string($0) }) }
        guard let r = await act("gitCommit", body), let data = try? JSONEncoder().encode(r) else { return nil }
        let res = try? AXJSON.decoder.decode(DevGitCommitResult.self, from: data)
        if res?.committed == true { await loadDiff(sessionId) }
        return res
    }

    public func gitPush(_ sessionId: String, forceWithLease: Bool = false) async -> DevGitPushResult? {
        guard let r = await act("gitPush", ["sessionId": .string(sessionId), "forceWithLease": .bool(forceWithLease)]),
              let data = try? JSONEncoder().encode(r) else { return nil }
        let res = try? AXJSON.decoder.decode(DevGitPushResult.self, from: data)
        if res?.pushed == true { await loadDiff(sessionId) }
        return res
    }

    public func gitCreatePr(_ sessionId: String, title: String, body: String, base: String? = nil, draft: Bool = false) async -> DevGitCreatePrResult? {
        var req: [String: JSONValue] = [
            "sessionId": .string(sessionId),
            "title": .string(title),
            "body": .string(body),
            "draft": .bool(draft),
        ]
        if let base, !base.trimmingCharacters(in: .whitespaces).isEmpty { req["base"] = .string(base.trimmingCharacters(in: .whitespaces)) }
        guard let r = await act("gitCreatePr", req),
              let prVal = r["pr"],
              let data = try? JSONEncoder().encode(prVal) else { return nil }
        let res = try? AXJSON.decoder.decode(DevGitCreatePrResult.self, from: data)
        if res != nil { await loadPRs(session: sessionId) }
        return res
    }

    @discardableResult
    public func gitFixChecks(_ sessionId: String, prNumber: Int? = nil, note: String? = nil) async -> Bool {
        var body: [String: JSONValue] = ["sessionId": .string(sessionId)]
        if let prNumber { body["prNumber"] = .number(Double(prNumber)) }
        if let note, !note.isEmpty { body["note"] = .string(note) }
        guard let r = await act("gitFixChecks", body) else { return false }
        if let s = try? AXJSON.decoder.decode(DevSession.self, from: JSONEncoder().encode(r["session"] ?? .null)) {
            if s.turns == nil && details[sessionId] != nil {
                mergeSummary(s, full: false)
            } else {
                details[sessionId] = s
                reapplyLocalAskExpiry(sessionId)
            }
        }
        follow(sessionId)
        return true
    }

    // MARK: - #1 Worktree Fan-out & Side-by-Side Compare

    public func fanoutCreate(
        host: String,
        repoPath: String,
        prompt: String,
        models: [String],
        images: [String] = [],
        title: String? = nil,
        baseRef: String? = nil,
        branchPrefix: String? = nil
    ) async -> (fanoutId: String, sessionIds: [String])? {
        var body: [String: JSONValue] = [
            "host": .string(host),
            "repoPath": .string(repoPath),
            "prompt": .string(prompt),
            "models": .array(models.map { .string($0) }),
        ]
        if !images.isEmpty { body["images"] = .array(images.map { .string($0) }) }
        if let title, !title.trimmingCharacters(in: .whitespaces).isEmpty { body["title"] = .string(title.trimmingCharacters(in: .whitespaces)) }
        if let baseRef, !baseRef.trimmingCharacters(in: .whitespaces).isEmpty { body["baseRef"] = .string(baseRef.trimmingCharacters(in: .whitespaces)) }
        if let branchPrefix, !branchPrefix.trimmingCharacters(in: .whitespaces).isEmpty { body["branchPrefix"] = .string(branchPrefix.trimmingCharacters(in: .whitespaces)) }
        guard let r = await act("fanoutCreate", body), let fid = r["fanoutId"]?.string else { return nil }
        let sids = r["sessionIds"]?.array.compactMap(\.string) ?? []
        await loadFanouts()
        await reloadQuietly()
        return (fid, sids)
    }

    public func loadFanouts() async {
        guard let client = client() else { return }
        let connGen = connectionGen
        fanoutsGen += 1
        let gen = fanoutsGen
        do {
            let r: DevFanoutListResponse = try await client.view("devstudio", query: ["fanouts": "1"])
            guard connGen == connectionGen, fanoutsGen == gen else { return }
            fanouts = r.fanouts
        } catch {
            // Auxiliary list fetch (like loadAttention/loadSessionUsage): never clobber the main session list error banner.
            return
        }
    }

    @discardableResult
    public func loadFanoutCompare(_ fanoutId: String) async -> DevFanoutCompare? {
        guard let client = client() else {
            fanoutCompareErrors[fanoutId] = "서버에 연결되어 있지 않아요."
            return nil
        }
        let connGen = connectionGen
        let gen = nextRequestSeq()
        fanoutCompareGen[fanoutId] = gen
        do {
            let cmp: DevFanoutCompare = try await client.view("devstudio", query: ["fanout": fanoutId])
            guard connGen == connectionGen, fanoutCompareGen[fanoutId] == gen else { return fanoutCompares[fanoutId] }
            cacheFanoutCompare(cmp, for: fanoutId)
            fanoutCompareErrors[fanoutId] = nil
            if let idx = fanouts.firstIndex(where: { $0.id == cmp.group.id }) { fanouts[idx] = cmp.group }
            else { fanouts.insert(cmp.group, at: 0) }
            return cmp
        } catch {
            if error is CancellationError || (error as? URLError)?.code == .cancelled || Task.isCancelled { return nil }
            guard connGen == connectionGen, fanoutCompareGen[fanoutId] == gen else { return nil }
            fanoutCompareErrors[fanoutId] = error.localizedDescription
            return nil
        }
    }

    private func forgetSessions(_ ids: [String]) {
        guard !ids.isEmpty else { return }
        let idSet = Set(ids)
        for sid in ids {
            stopFollowing(sid)
            openedOrder.removeAll { $0 == sid }
            detailsOrder.removeAll { $0 == sid }
            diffsOrder.removeAll { $0 == sid }
            prsOrder.removeAll { $0 == sid }
            let removedRow = sessions.first(where: { $0.id == sid })
            sessions.removeAll { $0.id == sid }
            details[sid] = nil
            sessionAsks[sid] = nil
            openAsks.removeAll { $0.sessionId == sid }
            diffs[sid] = nil
            prs[sid] = nil
            diffAnnotations[sid] = nil
            if let removedRow {
                total = max(0, total - 1)
                if let c = counts[removedRow.source], c > 0 { counts[removedRow.source] = c - 1 }
            }
        }
        if var snap = attention {
            snap.items.removeAll { idSet.contains($0.sessionId) }
            snap.snoozed.removeAll { idSet.contains($0.sessionId) }
            snap.counts = DevAttentionSnapshot.computeCounts(items: snap.items, snoozed: snap.snoozed)
            attention = snap
        }
        persistAnnotations()
        publish()
    }

    public func fanoutPick(
        fanoutId: String,
        winnerSessionId: String?,
        mode: String,
        hunks: [DevFanoutHunkPatch] = [],
        discardOthers: Bool? = nil,
        forceDiscard: Bool = false,
        targetBranch: String? = nil,
        allowProtected: Bool = false
    ) async -> DevFanoutPickResult? {
        var body: [String: JSONValue] = ["fanoutId": .string(fanoutId), "mode": .string(mode)]
        if let winnerSessionId, !winnerSessionId.isEmpty { body["winnerSessionId"] = .string(winnerSessionId) }
        if !hunks.isEmpty {
            body["hunks"] = .array(hunks.map { .object(["file": .string($0.file), "patch": .string($0.patch)]) })
        }
        if let discardOthers {
            body["discardOthers"] = .bool(discardOthers)
            if discardOthers && forceDiscard { body["forceDiscard"] = .bool(true) }
        }
        if let targetBranch, !targetBranch.isEmpty { body["targetBranch"] = .string(targetBranch) }
        if allowProtected { body["allowProtected"] = .bool(true) }
        guard let r = await act("fanoutPick", body), let data = try? JSONEncoder().encode(r) else { return nil }
        let res = try? AXJSON.decoder.decode(DevFanoutPickResult.self, from: data)
        if let discarded = res?.discarded, !discarded.isEmpty {
            forgetSessions(discarded)
        }
        await loadFanoutCompare(fanoutId)
        await loadFanouts()
        await reloadQuietly()
        return res
    }

    @discardableResult
    public func fanoutDiscard(fanoutId: String, sessionId: String? = nil, keepSessionId: String? = nil, forceDiscard: Bool = false) async -> [String]? {
        var body: [String: JSONValue] = ["fanoutId": .string(fanoutId)]
        if forceDiscard { body["forceDiscard"] = .bool(true) }
        if let sessionId, !sessionId.isEmpty { body["sessionId"] = .string(sessionId) }
        if let keepSessionId, !keepSessionId.isEmpty { body["keepSessionId"] = .string(keepSessionId) }
        guard let r = await act("fanoutDiscard", body) else { return nil }
        let discarded = r["discarded"]?.array.compactMap(\.string) ?? []
        if !discarded.isEmpty {
            forgetSessions(discarded)
        }
        _ = await loadFanoutCompare(fanoutId)
        await loadFanouts()
        await reloadQuietly()
        return discarded
    }

    // MARK: - #8 GitHub & Optional Linear Issues

    public func issuesKey(host: String, repo: String, state: String = "open", q: String = "") -> String {
        let trimmed = q.trimmingCharacters(in: .whitespacesAndNewlines)
        let base = "\(host)|\(repo)|\(state)"
        return trimmed.isEmpty ? base : "\(base)|q=\(trimmed)"
    }

    @discardableResult
    public func loadIssues(host: String? = nil, repo: String? = nil, sessionId: String? = nil, state: String = "open", q: String = "") async -> DevIssueList? {
        let trimmedSession = sessionId?.trimmingCharacters(in: .whitespacesAndNewlines)
        let effectiveSessionId = (trimmedSession?.isEmpty == false) ? trimmedSession : nil
        let trimmedQ = q.trimmingCharacters(in: .whitespacesAndNewlines)
        let baseKey = effectiveSessionId.map { "session:\($0)|\(state)" } ?? issuesKey(host: host ?? "server", repo: repo ?? "", state: state)
        let key = trimmedQ.isEmpty ? baseKey : "\(baseKey)|q=\(trimmedQ)"
        guard let client = client() else {
            issuesErrors[key] = "서버에 연결되어 있지 않아요."
            return nil
        }
        var query: [String: String] = ["state": state]
        if let effectiveSessionId {
            query["session"] = effectiveSessionId
        } else {
            if let host, !host.isEmpty { query["host"] = host }
            if let repo, !repo.isEmpty { query["repo"] = repo }
        }
        if !trimmedQ.isEmpty { query["q"] = trimmedQ }
        let connGen = connectionGen
        let gen = nextRequestSeq()
        issuesLoadGen[key] = gen
        do {
            let list: DevIssueList = try await client.view("devissues", query: query)
            guard connGen == connectionGen, issuesLoadGen[key] == gen else { return issuesByKey[key] }
            cacheIssues(list, for: key)
            issuesErrors[key] = nil
            return list
        } catch {
            if error is CancellationError || (error as? URLError)?.code == .cancelled || Task.isCancelled { return nil }
            guard connGen == connectionGen, issuesLoadGen[key] == gen else { return nil }
            issuesErrors[key] = error.localizedDescription
            return nil
        }
    }

    public func createFromIssue(
        host: String,
        repoPath: String,
        issue: DevIssue,
        models: [String] = [],
        promptExtra: String? = nil,
        worktree: Bool = true
    ) async -> String? {
        var issueObj: [String: JSONValue] = [
            "source": .string(issue.source),
            "identifier": .string(issue.identifier),
            "title": .string(issue.title),
            "url": .string(issue.url),
        ]
        if let n = issue.number { issueObj["number"] = .number(Double(n)) }
        if let b = issue.body { issueObj["body"] = .string(b) }
        if let br = issue.suggestedBranch { issueObj["suggestedBranch"] = .string(br) }
        var body: [String: JSONValue] = [
            "host": .string(host),
            "repoPath": .string(repoPath),
            "issue": .object(issueObj),
            "worktree": .bool(worktree),
        ]
        if !models.isEmpty {
            body["models"] = .array(models.map { .string($0) })
            body["model"] = .string(models[0])
        }
        if let extra = promptExtra, !extra.trimmingCharacters(in: .whitespaces).isEmpty {
            body["promptExtra"] = .string(extra.trimmingCharacters(in: .whitespaces))
        }
        guard let r = await act("createFromIssue", body), let id = r["sessionId"]?.string else { return nil }
        // Reflect the linked session only in cached issue lists belonging to the same (host, repoPath) and matching URL when present.
        let repoPrefix = "\(host)|\(repoPath)|"
        for key in Array(issuesByKey.keys) {
            let matchesTarget: Bool
            if key.hasPrefix(repoPrefix) {
                matchesTarget = true
            } else if key.hasPrefix("session:") {
                let after = key.dropFirst("session:".count)
                let sid = String(after.split(separator: "|", maxSplits: 1).first ?? "")
                if let s = session(sid) {
                    matchesTarget = s.host == host && s.repoPath == repoPath
                } else {
                    matchesTarget = false
                }
            } else {
                matchesTarget = false
            }
            guard matchesTarget, var list = issuesByKey[key] else { continue }
            var changed = false
            for i in list.issues.indices {
                let item = list.issues[i]
                let urlMatches = issue.url.isEmpty || item.url.isEmpty || item.url == issue.url
                if item.id == issue.id && urlMatches {
                    list.issues[i].linkedSessionId = id
                    changed = true
                }
            }
            if changed { issuesByKey[key] = list }
        }
        await reloadQuietly()
        return id
    }

    public func loadPreview() async {
        guard let client = client() else { return }
        preview = try? await client.get("dev/preview")
    }

    public func simulatorURL(_ sim: DevPreview.Simulator) -> URL? { client()?.url("dev/preview/sim/\(sim.host)/\(sim.udid).jpg") }
    public func webURL(_ web: DevPreview.Web, path: String = "") -> URL? { proxiedWebURL(host: web.host, port: web.port, path: path) }
    /// Builds a validated `/m/v1/app/dev/web/<host>/<port>/<path>` URL guaranteed not to escape its proxy prefix or origin.
    public func proxiedWebURL(host: String, port: Int, path: String = "") -> URL? {
        guard let client = client(),
              DevPreviewTarget.isAllowedProxyPort(port),
              host.wholeMatch(of: /^[A-Za-z0-9][A-Za-z0-9_-]{0,30}$/) != nil else { return nil }
        let base = client.url("dev/web/\(host)/\(port)/")
        guard !path.isEmpty, path != "/" else { return base }
        var rawPath = path
        var rawFragment: String?
        var rawQuery: String?
        if let hash = rawPath.firstIndex(of: "#") {
            rawFragment = String(rawPath[rawPath.index(after: hash)...])
            rawPath = String(rawPath[..<hash])
        }
        if let q = rawPath.firstIndex(of: "?") {
            rawQuery = String(rawPath[rawPath.index(after: q)...])
            rawPath = String(rawPath[..<q])
        }
        // Reject backslashes, protocol-relative prefixes (`//`), and scheme injections on the path component (allowing URLs in query params like `?next=https://...`).
        if rawPath.contains("\\") || rawPath.hasPrefix("//") || rawPath.contains("://") { return nil }
        let segments = rawPath.split(separator: "/", omittingEmptySubsequences: true)
        var decodedSegments: [String] = []
        decodedSegments.reserveCapacity(segments.count)
        for seg in segments {
            let decoded = String(seg).removingPercentEncoding ?? String(seg)
            if decoded == ".." || decoded == "." || decoded.contains("/") || decoded.contains("\\") { return nil }
            decodedSegments.append(decoded)
        }
        guard var comps = URLComponents(url: base, resolvingAgainstBaseURL: false) else { return nil }
        let basePrefix = base.path.hasSuffix("/") ? base.path : base.path + "/"
        // Assign decoded segments to `comps.path` so Foundation percent-encodes once without double-encoding `%20`,
        // preserving a trailing slash (`/settings/`) for relative-asset dev servers.
        let joined = decodedSegments.joined(separator: "/")
        let trailingSlash = rawPath.hasSuffix("/") && !decodedSegments.isEmpty ? "/" : ""
        comps.path = basePrefix + joined + trailingSlash
        if let rawQuery, !rawQuery.isEmpty {
            if Self.isValidPercentEncoded(rawQuery, allowed: .urlQueryAllowed) {
                comps.percentEncodedQuery = rawQuery
            } else {
                comps.query = rawQuery
            }
        }
        if let rawFragment, !rawFragment.isEmpty {
            if Self.isValidPercentEncoded(rawFragment, allowed: .urlFragmentAllowed) {
                comps.percentEncodedFragment = rawFragment
            } else {
                comps.fragment = rawFragment
            }
        }
        guard let built = comps.url,
              (built.standardized.path + "/").hasPrefix(basePrefix),
              built.scheme == client.config.baseURL.scheme,
              client.isOwnURL(built) else { return nil }
        return built
    }

    /// Returns true iff every character is either an RFC 3986 allowed character or a valid `%HH` escape sequence.
    private static func isValidPercentEncoded(_ s: String, allowed: CharacterSet) -> Bool {
        let scalars = Array(s.unicodeScalars)
        var i = 0
        while i < scalars.count {
            let c = scalars[i]
            if c == "%" {
                guard i + 2 < scalars.count,
                      Self.isHexDigit(scalars[i + 1]),
                      Self.isHexDigit(scalars[i + 2]) else { return false }
                i += 3
            } else if allowed.contains(c) {
                i += 1
            } else {
                return false
            }
        }
        return true
    }

    private static func isHexDigit(_ s: Unicode.Scalar) -> Bool {
        let v = s.value
        return (0x30...0x39).contains(v) || (0x41...0x46).contains(v) || (0x61...0x66).contains(v)
    }
    public func openOnSimulator(_ sim: DevPreview.Simulator, url: String) async {
        guard let client = client() else { return }
        let _: OKResponse? = try? await client.post("dev/preview/sim/\(sim.host)/\(sim.udid)/open", json: ["url": .string(url)])
    }

    // MARK: composer draft injection (Design Mode, Terminal snippets)

    public func setComposerDraftText(_ text: String, for sessionId: String) {
        draftTextOrder.removeAll { $0 == sessionId }
        if text.isEmpty {
            composerDraftText.removeValue(forKey: sessionId)
            return
        }
        composerDraftText[sessionId] = text
        draftTextOrder.append(sessionId)
        while draftTextOrder.count > Self.maxCachedDraftSessions {
            let evicted = draftTextOrder.removeFirst()
            composerDraftText.removeValue(forKey: evicted)
        }
    }

    public func setComposerDraftFiles(_ files: [DevDraftAttachment], for sessionId: String) {
        draftFilesOrder.removeAll { $0 == sessionId }
        if files.isEmpty {
            composerDraftFiles.removeValue(forKey: sessionId)
            return
        }
        composerDraftFiles[sessionId] = files
        draftFilesOrder.append(sessionId)
        while draftFilesOrder.count > Self.maxCachedDraftSessions {
            let evicted = draftFilesOrder.removeFirst()
            composerDraftFiles.removeValue(forKey: evicted)
        }
    }

    public func setComposerDraftSelection(_ selection: DevComposerSelectionDraft?, for sessionId: String) {
        draftSelectionOrder.removeAll { $0 == sessionId }
        guard let selection, !selection.isDefault else {
            composerDraftSelection.removeValue(forKey: sessionId)
            return
        }
        composerDraftSelection[sessionId] = selection
        draftSelectionOrder.append(sessionId)
        while draftSelectionOrder.count > Self.maxCachedDraftSessions {
            let evicted = draftSelectionOrder.removeFirst()
            composerDraftSelection.removeValue(forKey: evicted)
        }
    }

    public func injectIntoComposer(_ sessionId: String, text: String, attachmentData: Data? = nil, attachmentName: String? = nil, attachmentContentType: String? = nil) {
        let item = DevPendingInjection(
            text: text,
            attachmentData: attachmentData,
            attachmentName: attachmentName,
            attachmentContentType: attachmentContentType
        )
        pendingInjections[sessionId, default: []].append(item)
    }

    public func consumeInjections(for sessionId: String) -> [DevPendingInjection] {
        pendingInjections.removeValue(forKey: sessionId) ?? []
    }
}

/// Unsent model/multi-agent composer selection held in `DevStore` so split-pane transitions never silently revert to the session default model.
public struct DevComposerSelectionDraft: Sendable, Equatable {
    public var picked: String?
    public var targets: [String]
    public var mode: String
    public var multi: Bool

    public var isDefault: Bool {
        picked == nil && targets.isEmpty && !multi && mode == "relay"
    }

    public init(picked: String? = nil, targets: [String] = [], mode: String = "relay", multi: Bool = false) {
        self.picked = picked; self.targets = targets; self.mode = mode; self.multi = multi
    }
}

/// Unsent file/image attachment held in `DevStore` so toggling split panes preserves the user's draft.
public struct DevDraftAttachment: Identifiable, Sendable, Equatable {
    public let id: UUID
    public var data: Data
    public var name: String
    public var contentType: String

    public init(id: UUID = UUID(), data: Data, name: String, contentType: String) {
        self.id = id; self.data = data; self.name = name; self.contentType = contentType
    }
}

/// Context snippet + optional cropped screenshot queued for a session's composer from another split pane.
public struct DevPendingInjection: Identifiable, Sendable, Equatable {
    public let id: UUID
    public var text: String
    public var attachmentData: Data?
    public var attachmentName: String?
    public var attachmentContentType: String?

    public init(id: UUID = UUID(), text: String, attachmentData: Data? = nil, attachmentName: String? = nil, attachmentContentType: String? = nil) {
        self.id = id
        self.text = text
        self.attachmentData = attachmentData
        self.attachmentName = attachmentName
        self.attachmentContentType = attachmentContentType
    }
}

/// Progress of everything a coordinator session runs: finished (or idle) work over all work.
public struct DevWorkProgress: Equatable, Sendable {
    public var done: Int
    public var total: Int
    public var busy: Bool
    public var failed: Bool
    public init(done: Int, total: Int, busy: Bool, failed: Bool) { self.done = done; self.total = total; self.busy = busy; self.failed = failed }
}
