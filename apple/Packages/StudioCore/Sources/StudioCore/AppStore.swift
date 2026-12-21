import Foundation
import Observation

/// An image or file attached to a pending outgoing message (shown optimistically before server echo).
public struct PendingAttachment: Identifiable, Hashable, Sendable, Codable {
    public var id: String
    public var name: String
    public var contentType: String
    public var data: Data
    public var isImage: Bool {
        FileTypeDetector.detect(fileName: name, contentType: contentType, data: data) == .image
    }
    public init(id: String = UUID().uuidString, name: String, contentType: String, data: Data) {
        self.id = id; self.name = name; self.contentType = contentType; self.data = data
    }
}

/// A message the owner wrote that the server has not echoed yet.
public struct PendingMessage: Identifiable, Hashable, Sendable, Codable {
    public var id: String
    public var channel: String
    public var text: String
    public var imageData: Data?
    public var attachments: [PendingAttachment]? = nil
    public var at: Date
    public var seq: Int?
    public var failed: Bool
    /// 댓글: the line this message answers (shown as a quote while it sends; resent with the message).
    public var replyTo: ReplyRef? = nil

    public init(
        id: String,
        channel: String,
        text: String,
        imageData: Data? = nil,
        attachments: [PendingAttachment]? = nil,
        at: Date,
        seq: Int? = nil,
        failed: Bool,
        replyTo: ReplyRef? = nil
    ) {
        self.id = id
        self.channel = channel
        self.text = text
        self.imageData = imageData
        self.attachments = attachments
        self.at = at
        self.seq = seq
        self.failed = failed
        self.replyTo = replyTo
    }
}

public enum ConnectionState: Equatable, Sendable {
    case unpaired, connecting, live, reconnecting(String), locked(until: Date), offline(String)
    public var label: String {
        switch self {
        case .unpaired: "연결 안 됨"
        case .connecting: "연결하는 중"
        case .live: "실시간"
        case .reconnecting: "다시 연결하는 중"
        case .locked(let d): "잠김 · \(d.formatted(date: .omitted, time: .shortened))까지"
        case .offline(let m): m
        }
    }
    public var isLive: Bool { self == .live }
}

/// The app's one source of truth for the conversation log, rooms and cards. Shared by iOS and macOS.
@MainActor @Observable
public final class AppStore {
    public private(set) var config: ServerConfig?
    public private(set) var client: APIClient?
    public private(set) var connection: ConnectionState = .unpaired
    public private(set) var capabilities = Capabilities()
    public private(set) var capabilitiesLoaded = false
    public private(set) var status: ServerStatus?
    public private(set) var channels: [Channel] = []
    public private(set) var bots: BotsView?
    public private(set) var lastSeq = 0
    public private(set) var oldestLoadedSeq = 0
    public var pending: [PendingMessage] = [] { didSet { if !suppressPendingSave { savePending() } } }
    public var lastError: String? { didSet { if let e = lastError { toast = e } } }
    /// A short line shown at the bottom for a few seconds.
    public var toast: String?

    /// True while Latte's main control tower (`""`) is currently sending or awaiting a reply.
    public var latteTyping: Bool {
        if pending.contains(where: { $0.channel.isEmpty && !$0.failed }) { return true }
        let tl = timelines[""] ?? []
        guard let lastOwner = tl.last(where: { $0.isOwner }) else { return false }
        let answered = tl.contains { $0.seq > lastOwner.seq && !$0.isOwner && ($0.kind == .message || $0.kind == .card || $0.kind == .delegation) }
        return !answered && Date.now.timeIntervalSince(lastOwner.at) < 300
    }

    /// Events per room ("" = 라떼), ordered by seq.
    public private(set) var timelines: [String: [AppEvent]] = [:]
    /// Open cards by id, newest last.
    public private(set) var openCards: [String: AppEvent] = [:]
    public private(set) var closedCards: [String: AppEvent] = [:]
    public private(set) var reactions: [Int: [String]] = [:]
    public private(set) var readSeq: [String: Int] = [:]

    @ObservationIgnored private var answeringCards: [String: UUID] = [:]
    @ObservationIgnored private var pendingReactions: [Int: [String]] = [:]
    @ObservationIgnored private var seen = Set<Int>()
    @ObservationIgnored private var suppressPendingSave = false
    @ObservationIgnored private var inFlightPendingIds = Set<String>()
    @ObservationIgnored private var backfillTask: Task<Void, Never>?
    @ObservationIgnored private var backfillTaskId: UUID?
    @ObservationIgnored private var backfillGen = 0
    @ObservationIgnored public private(set) var isAppActive = true
    @ObservationIgnored private var activeWaiters: [UUID: CheckedContinuation<Void, Never>] = [:]
    @ObservationIgnored private var streamTask: Task<Void, Never>?
    @ObservationIgnored private var streamTaskId: UUID?
    @ObservationIgnored private var disconnectGraceTask: Task<Void, Never>?
    @ObservationIgnored private var streamIsConnected = false
    @ObservationIgnored var disconnectGraceDelay: Duration = .seconds(4)
    @ObservationIgnored private var refreshTask: Task<Void, Never>?
    /// Bumped by stop(): a start() still loading when the store stopped (or switched servers) must not open a stream.
    @ObservationIgnored private var lifecycle = 0
    /// The lifecycle a start() is loading for. Set before the first await, so a second start() (root view + resume) returns.
    @ObservationIgnored private var startingFor: Int?
    /// How many times a stream was opened (tests).
    @ObservationIgnored private(set) var streamsOpened = 0
    @ObservationIgnored public var onEvent: ((AppEvent) -> Void)?
    @ObservationIgnored private let cache: EventCache
    @ObservationIgnored private let fileCache: FileCache
    @ObservationIgnored private let clearCredentials: @Sendable () -> Void

    public init(
        cache: EventCache = EventCache(),
        fileCache: FileCache = .shared,
        loadCredentials: @Sendable () -> ServerConfig? = { CredentialStore.load() },
        clearCredentials: @escaping @Sendable () -> Void = { CredentialStore.clear() }
    ) {
        self.cache = cache
        self.fileCache = fileCache
        self.clearCredentials = clearCredentials
        if let c = loadCredentials() { adopt(c) }
    }

    // MARK: pairing

    public func pair(link: PairLink, code: String) async throws {
        let c = try await Pairing.pair(link, code: code)
        CredentialStore.save(c)
        adopt(c)
        // Not tied to the caller: the pairing screen goes away (and cancels its task) as soon as we are paired.
        Task { await self.start() }
    }

    /// Desktop mode on the server Mac itself: the local token file ax-devstudio writes (~/.ax-devstudio/desktop.token).
    public func connectLocal(baseURL: URL, token: String) async {
        let c = ServerConfig(baseURL: baseURL, token: token, deviceId: "local", deviceName: "이 맥")
        CredentialStore.save(c)
        adopt(c)
        Task { await self.start() }
    }

    public func unpair() async {
        let oldClient = client
        let oldPendingKey = pendingKey
        stop()
        let generation = lifecycle
        clearCredentials()
        cache.clear()
        // Purge local file cache & abort in-flight downloads BEFORE setting `config = nil` (which allows re-pairing)
        // and BEFORE awaiting remote `POST unpair`, so an old disconnect can never wipe a new connection's downloads.
        await fileCache.clearAll(force: true)
        if generation == lifecycle {
            config = nil; client = nil; connection = .unpaired
            capabilities = Capabilities(); capabilitiesLoaded = false
            status = nil
            timelines = [:]; openCards = [:]; closedCards = [:]; reactions = [:]; pendingReactions = [:]; readSeq = [:]
            channels = []; bots = nil; seen = []; lastSeq = 0; oldestLoadedSeq = 0
            suppressPendingSave = true
            pending = []
            suppressPendingSave = false
            inFlightPendingIds.removeAll()
            replyDraft = [:]; lastError = nil; toast = nil
            UserDefaults.standard.removeObject(forKey: oldPendingKey)
        }
        if let oldClient { _ = try? await oldClient.post("unpair", as: OKResponse.self) }
    }

    func adopt(_ c: ServerConfig, serverId: String? = nil) {
        let prev = config
        let urlChanged = prev.map { $0.baseURL != c.baseURL } ?? false
        let deviceChanged = prev.map { $0.deviceId != c.deviceId } ?? false
        let tokenChanged = prev.map { $0.token != c.token } ?? false
        // Switching transport (e.g. Tailscale <-> Cloud Relay) for the same paired server/device
        // preserves timelines, cards, outbox, and file caches while immediately resetting the client/stream.
        let sameServerTransportSwitch: Bool = {
            guard let prev, urlChanged else { return false }
            let sameDeviceAndToken = !prev.deviceId.isEmpty && prev.deviceId == c.deviceId && prev.token == c.token
            let sameServerId = serverId.map { !$0.isEmpty && status?.serverId == $0 } ?? false
            return sameDeviceAndToken || sameServerId
        }()
        let switching = prev != nil && (urlChanged || deviceChanged) && !sameServerTransportSwitch
        if switching {
            stop()
            capabilities = Capabilities(); capabilitiesLoaded = false
            status = nil
            timelines = [:]; openCards = [:]; closedCards = [:]; reactions = [:]; pendingReactions = [:]; readSeq = [:]
            channels = []; bots = nil; seen = []; lastSeq = 0; oldestLoadedSeq = 0
            suppressPendingSave = true
            pending = []
            suppressPendingSave = false
            inFlightPendingIds.removeAll()
            replyDraft = [:]
            let fc = fileCache
            Task { await fc.resetForServerSwitch() }
        } else if tokenChanged || sameServerTransportSwitch {
            stop()
        }
        config = c
        client = APIClient(config: c)
        connection = .connecting
        cache.scope = Self.cacheScope(c)
        for e in cache.load() { ingest(e, live: false) }
        restorePendingOutbox()
    }

    /// One cache per server (origin + normalized path prefix) + device, so another server or relay tenant's lines never show up here.
    public static func cacheScope(_ c: ServerConfig) -> String {
        let pathPrefix = APIClient.normalizedPathPrefix(of: c.baseURL)
        let raw = "\(c.baseURL.host() ?? "")-\(c.baseURL.port ?? 0)-\(pathPrefix)-\(c.deviceId)"
        return String(raw.map { $0.isLetter || $0.isNumber || $0 == "-" ? $0 : "_" })
    }

    // MARK: lifecycle

    public func start() async {
        guard let client else { connection = .unpaired; return }
        if streamTask != nil || startingFor == lifecycle { return }
        let generation = lifecycle
        startingFor = generation
        defer { if startingFor == generation { startingFor = nil } }
        connection = .connecting
        async let caps: Capabilities? = try? client.get("capabilities")
        async let st: ServerStatus? = try? client.get("status")
        let loadedCaps = await caps
        let loadedStatus = await st
        guard generation == lifecycle, self.client === client else { return }
        if let c = loadedCaps {
            capabilities = c
            capabilitiesLoaded = true
        }
        status = loadedStatus
        await refreshRooms()
        await backfill()
        await reloadApprovals() // the server's list is the truth: older card_closed lines may be outside the loaded window
        guard generation == lifecycle, self.client === client, streamTask == nil else { return }
        flushOutbox()
        openStream()
        refreshTask = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(45))
                guard !Task.isCancelled, let self, self.lifecycle == generation else { break }
                guard self.isAppActive else { continue }
                await self.refreshRooms()
            }
        }
    }

    public func setAppActive(_ active: Bool) {
        isAppActive = active
        if active {
            resumeActiveWaiters()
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

    public func stop() {
        lifecycle += 1
        answeringCards.removeAll()
        inFlightPendingIds.removeAll()
        cancelDisconnectGrace()
        streamIsConnected = false
        streamTaskId = nil
        streamTask?.cancel(); streamTask = nil
        refreshTask?.cancel(); refreshTask = nil
        backfillTask?.cancel(); backfillTask = nil; backfillTaskId = nil
        resumeActiveWaiters()
    }

    /// Called when the app comes back to the foreground or when the user taps Reconnect.
    public func resume(forceReconnect: Bool = false) async {
        setAppActive(true)
        guard client != nil else { return }
        if streamTask == nil { await start(); return }
        if forceReconnect {
            cancelDisconnectGrace()
            streamIsConnected = false
            connection = .connecting
            openStream()
            await backfill()
            await refreshRooms()
            return
        }
        // A stream waiting out its backoff (up to 30 s) or dropped during grace window: reconnect now instead.
        if (!connection.isLive || !streamIsConnected), !isLocked { openStream() }
        await backfill(); await refreshRooms()
    }

    var isLocked: Bool {
        if case .locked(let until) = connection { return until > .now }
        return false
    }

    private func cancelDisconnectGrace() {
        disconnectGraceTask?.cancel()
        disconnectGraceTask = nil
    }

    private func reportTransientDisconnect(_ target: ConnectionState) {
        streamIsConnected = false
        guard connection.isLive else {
            cancelDisconnectGrace()
            connection = target
            return
        }
        // ~4s grace period prevents transient Wi-Fi/relay drops from flashing offline banners in UI.
        disconnectGraceTask?.cancel()
        let delay = disconnectGraceDelay
        disconnectGraceTask = Task { [weak self] in
            if delay > .zero {
                try? await Task.sleep(for: delay)
            }
            guard !Task.isCancelled, let self, !self.streamIsConnected else { return }
            self.connection = target
            self.disconnectGraceTask = nil
        }
    }

    private func openStream() {
        streamTask?.cancel()
        let taskId = UUID()
        streamTaskId = taskId
        streamsOpened += 1
        streamTask = Task { [weak self] in await self?.runStream(id: taskId) }
    }

    public func refreshRooms() async {
        guard let client else { return }
        let generation = lifecycle
        do {
            let v: ChannelsView = try await client.view("channels")
            guard generation == lifecycle, self.client === client else { return }
            channels = v.channels
            for c in v.channels { if let r = c.readSeq { readSeq[c.id] = max(readSeq[c.id] ?? 0, r) } }
        } catch {
            guard generation == lifecycle, self.client === client else { return }
            if !(error is CancellationError) { lastError = error.localizedDescription }
        }
        if bots == nil || Int.random(in: 0..<4) == 0, let b: BotsView = try? await client.view("bots") {
            guard generation == lifecycle, self.client === client else { return }
            bots = b
        }
        if let st: ServerStatus = try? await client.get("status") {
            guard generation == lifecycle, self.client === client else { return }
            status = st
        }
        guard generation == lifecycle, self.client === client else { return }
        await reloadApprovals()
    }

    /// Loads everything after the newest seq we know (or the last ~1500 lines on a fresh start).
    /// Coalesces concurrent calls for the same lifecycle into a single in-flight request.
    public func backfill() async {
        guard client != nil else { return }
        if let existing = backfillTask, backfillGen == lifecycle {
            await existing.value
            return
        }
        let generation = lifecycle
        let taskId = UUID()
        backfillGen = generation
        backfillTaskId = taskId
        let task = Task<Void, Never> { [weak self] in
            await self?.performBackfill(generation: generation)
        }
        backfillTask = task
        await task.value
        if backfillTaskId == taskId {
            backfillTask = nil
            backfillTaskId = nil
        }
    }

    private func performBackfill(generation: Int) async {
        guard let client, generation == lifecycle else { return }
        do {
            var after = lastSeq
            if after == 0 {
                let st: ServerStatus = try await client.get("status")
                guard generation == lifecycle, self.client === client else { return }
                status = st
                after = max(0, (st.lastSeq ?? 0) - 1500)
            }
            for _ in 0..<20 {
                let page: EventsPage = try await client.get("events", query: ["after": "\(after)", "limit": "200"])
                guard generation == lifecycle, self.client === client else { return }
                for e in page.events { ingest(e, live: false) }
                guard let last = page.events.last?.seq, last < page.lastSeq else { break }
                after = last
            }
            if oldestLoadedSeq == 0 { oldestLoadedSeq = timelines.values.compactMap(\.first?.seq).min() ?? 0 }
            persist()
        } catch let e as APIError {
            guard generation == lifecycle, self.client === client else { return }
            handle(e)
        } catch {}
    }

    private func runStream(id: UUID) async {
        defer {
            if streamTaskId == id {
                streamTask = nil
                streamTaskId = nil
                streamIsConnected = false
            }
        }
        var baseDelay: Double = 1
        var delay: Double = baseDelay
        while !Task.isCancelled {
            if !isAppActive {
                await waitUntilAppActive()
                if Task.isCancelled { return }
            }
            guard let client else { return }
            var r = client.request(client.url("stream"))
            if lastSeq > 0 { r.setValue("\(lastSeq)", forHTTPHeaderField: "Last-Event-ID") }
            do {
                // `.live` only once the server accepted the stream: flipping it early toggles the iPhone's live bar.
                for try await m in SSE.stream(r, session: client.urlSession, baseURL: client.config.baseURL, announceOpen: true) {
                    if let retryMs = m.retry {
                        baseDelay = min(60, max(0.5, Double(retryMs) / 1000.0))
                    }
                    if m.event == SSE.openEvent {
                        cancelDisconnectGrace()
                        streamIsConnected = true
                        connection = .live
                        delay = baseDelay
                        continue
                    }
                    guard let data = m.data.data(using: .utf8), let e = try? AXJSON.decoder.decode(AppEvent.self, from: data) else { continue }
                    ingest(e, live: true)
                    delay = baseDelay
                }
                if Task.isCancelled { return } // replaced by a newer stream (resume) or stopped
                reportTransientDisconnect(.reconnecting("스트림이 끝났어요"))
            } catch let e as APIError {
                if Task.isCancelled { return }
                handle(e, transient: true)
                if case .unauthorized = e { return }
                if case .locked(let s) = e {
                    try? await Task.sleep(for: .seconds(Double(max(1, s))))
                    continue
                }
                if case .rateLimited = e {
                    delay = min(max(delay * 2, 5), 60)
                    let jittered = delay * Double.random(in: 0.8...1.2)
                    try? await Task.sleep(for: .seconds(jittered))
                    if Task.isCancelled { return }
                    await backfill()
                    continue
                }
            } catch is CancellationError {
                if Task.isCancelled { return }
                reportTransientDisconnect(.reconnecting("연결이 끊겼어요"))
            } catch {
                if Task.isCancelled { return }
                reportTransientDisconnect(.reconnecting(error.localizedDescription))
            }
            let jittered = delay * Double.random(in: 0.8...1.2)
            try? await Task.sleep(for: .seconds(jittered))
            if Task.isCancelled { return }
            delay = min(delay * 2, 30)
            if !isAppActive {
                await waitUntilAppActive()
                if Task.isCancelled { return }
            }
            await backfill()
        }
    }

    private func handle(_ e: APIError, transient: Bool = false) {
        switch e {
        case .unauthorized:
            cancelDisconnectGrace()
            streamIsConnected = false
            connection = .offline("연결이 해제됐어요. 다시 연결해 주세요.")
        case .locked(let s):
            cancelDisconnectGrace()
            streamIsConnected = false
            connection = .locked(until: .now.addingTimeInterval(Double(s)))
        case .offline:
            if transient { reportTransientDisconnect(.offline("서버에 닿지 않아요")) }
            else if !connection.isLive { connection = .offline("서버에 닿지 않아요") }
        default:
            if transient { reportTransientDisconnect(.reconnecting(e.localizedDescription)) }
            else if !connection.isLive { connection = .reconnecting(e.localizedDescription) }
        }
    }

    // MARK: events

    func ingest(_ e: AppEvent, live: Bool) {
        guard !seen.contains(e.seq) else { return }
        seen.insert(e.seq)
        lastSeq = max(lastSeq, e.seq)
        switch e.kind {
        case .card:
            if let id = e.cardId {
                // Older history may arrive after a close or after the follow-up form.
                if closedCards[id] == nil, (openCards[id]?.seq ?? 0) <= e.seq { openCards[id] = e }
                if let i = timelines[e.room]?.firstIndex(where: { $0.cardId == id && $0.kind == .card }) {
                    if let previous = timelines[e.room]?[i], previous.seq < e.seq {
                        timelines[e.room]?[i] = e // a follow-up card (form) replaces the earlier one
                    }
                    return
                }
            }
        case .cardClosed:
            if let id = e.cardId { openCards[id] = nil; closedCards[id] = e }
            return
        case .reaction:
            if let t = e.target, let emoji = e.emoji {
                if let idx = pendingReactions[t]?.firstIndex(of: emoji) {
                    pendingReactions[t]?.remove(at: idx)
                    if pendingReactions[t]?.isEmpty == true { pendingReactions[t] = nil }
                } else {
                    reactions[t, default: []].append(emoji)
                }
            }
            return
        case .read:
            readSeq[e.room] = max(readSeq[e.room] ?? 0, e.upTo ?? 0)
            return
        default: break
        }
        if e.isOwner {
            // The server's copy can arrive before the send's answer gives us its seq: match it by text then too, so the
            // message is never shown twice (once as "보내는 중", once from the server) until the answer lands.
            if let i = pending.firstIndex(where: { p in (p.seq == e.seq) || (e.clientId != nil && p.id == e.clientId) }) {
                pending.remove(at: i)
            } else if let i = pending.firstIndex(where: { p in !p.failed && p.channel == e.room
                        && p.text.trimmingCharacters(in: .whitespacesAndNewlines) == (e.text ?? "").trimmingCharacters(in: .whitespacesAndNewlines) }) {
                pending.remove(at: i)
            }
        }
        var list = timelines[e.room] ?? []
        if let last = list.last, last.seq > e.seq {
            let i = list.firstIndex { $0.seq > e.seq } ?? list.endIndex
            list.insert(e, at: i)
        } else {
            list.append(e)
        }
        if list.count > 3000 {
            let overflow = list.count - 3000
            for removed in list.prefix(overflow) {
                seen.remove(removed.seq)
            }
            list.removeFirst(overflow)
        }
        timelines[e.room] = list
        if live {
            onEvent?(e)
            if e.seq % 20 == 0 { persist() }
        }
    }

    public func timeline(_ room: String) -> [AppEvent] { timelines[room] ?? [] }

    public func unread(_ room: String) -> Int {
        let r = readSeq[room] ?? 0
        let local = timeline(room).filter { $0.seq > r && !$0.isOwner && ($0.kind == .message || $0.kind == .card) }.count
        if let c = channels.first(where: { $0.id == room }), let u = c.unread, local == 0, (c.lastSeq ?? 0) > lastSeq { return u }
        return local
    }

    public var totalUnread: Int { Set(channels.map(\.id) + [""]).reduce(0) { $0 + unread($1) } }

    public func lastEvent(_ room: String) -> AppEvent? {
        timeline(room).last { $0.kind == .message || $0.kind == .card || $0.kind == .notice || $0.kind == .delegation }
    }

    /// Open cards that have not expired, newest first.
    public var approvals: [AppEvent] {
        openCards.values.filter { ($0.expiresAt ?? .distantFuture) > .now }.sorted { $0.seq > $1.seq }
    }
    public var approvalCount: Int { approvals.count }

    /// Loads older lines of a room (scrolling up). Uses the room filter when the server has it.
    public func loadOlder(_ room: String) async -> Bool {
        guard let client, let first = timeline(room).first?.seq, first > 1 else { return false }
        let generation = lifecycle
        let after = max(0, first - 400)
        guard let page: EventsPage = try? await client.get("events", query: ["after": "\(after)", "limit": "200", "channel": room]),
              generation == lifecycle, self.client === client else { return false }
        let before = timeline(room).count
        for e in page.events where e.seq < first { ingest(e, live: false) }
        return timeline(room).count > before
    }

    public func markRead(_ room: String) {
        guard let upTo = timeline(room).last?.seq, upTo > (readSeq[room] ?? 0) else { return }
        readSeq[room] = upTo
        guard let client, capabilities.has("read-sync") else { return }
        Task { _ = try? await client.post("read", json: ["channel": .string(room), "upTo": .number(Double(upTo))], as: OKResponse.self) }
    }

    // MARK: outbox (survives restarts; the server de-duplicates by clientId)

    var pendingKey: String { "ax.studio.pending.\(cache.scope)" }

    func savePending() {
        let textOnly = pending.filter { $0.imageData == nil && ($0.attachments?.isEmpty ?? true) && $0.seq == nil }
        if let data = try? JSONEncoder().encode(textOnly) { UserDefaults.standard.set(data, forKey: pendingKey) }
    }

    /// Restores persisted text-only outbox items for the active server scope into `pending` (deduplicated against loaded timelines).
    func restorePendingOutbox() {
        guard let data = UserDefaults.standard.data(forKey: pendingKey),
              let saved = try? JSONDecoder().decode([PendingMessage].self, from: data), !saved.isEmpty else { return }
        let echoedClientIds = Set(timelines.values.flatMap { $0.compactMap(\.clientId) })
        let existingIds = Set(pending.map(\.id))
        let toRestore = saved.filter { !existingIds.contains($0.id) && !echoedClientIds.contains($0.id) }
        guard !toRestore.isEmpty else { return }
        suppressPendingSave = true
        pending.append(contentsOf: toRestore)
        suppressPendingSave = false
    }

    /// Resends text messages that never reached the server (app killed, offline).
    func flushOutbox() {
        restorePendingOutbox()
        let toSend = pending.filter { p in
            p.imageData == nil && (p.attachments?.isEmpty ?? true) && p.seq == nil && !inFlightPendingIds.contains(p.id)
        }
        for p in toSend {
            send(p.text, in: p.channel, clientId: p.id, replyTo: p.replyTo)
        }
    }

    // MARK: actions

    public func send(_ text: String, in room: String, clientId: String? = nil, replyTo: ReplyRef? = nil) {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, let client else { return }
        let generation = lifecycle
        let id = clientId ?? UUID().uuidString
        let reply = capabilities.has("reply") ? replyTo : nil
        if let idx = pending.firstIndex(where: { $0.id == id }) {
            pending[idx].failed = false
        } else {
            pending.append(PendingMessage(id: id, channel: room, text: trimmed, at: .now, failed: false, replyTo: reply))
        }
        inFlightPendingIds.insert(id)
        Task { [weak self] in
            defer {
                if let self { self.inFlightPendingIds.remove(id) }
            }
            var body: [String: JSONValue] = ["text": .string(trimmed), "clientId": .string(id)]
            if !room.isEmpty { body["channel"] = .string(room) }
            if let reply { body["replyTo"] = .number(Double(reply.seq)) }
            do {
                let r: OKResponse = try await client.post("messages", json: body)
                guard let self, self.lifecycle == generation, self.client === client else { return }
                if let i = self.pending.firstIndex(where: { $0.id == id }) {
                    if let s = r.seq, self.seen.contains(s) { self.pending.remove(at: i) } else { self.pending[i].seq = r.seq }
                }
            } catch {
                guard let self, self.lifecycle == generation, self.client === client else { return }
                if let i = self.pending.firstIndex(where: { $0.id == id }) { self.pending[i].failed = true }
                self.lastError = error.localizedDescription
            }
        }
    }

    public func retry(_ p: PendingMessage) {
        pending.removeAll { $0.id == p.id }
        if let atts = p.attachments, !atts.isEmpty {
            sendWithAttachments(p.text, files: atts, in: p.channel, replyTo: p.replyTo)
        } else if let data = p.imageData {
            share(data, name: "image.jpg", contentType: "image/jpeg", in: p.channel, caption: p.text)
        } else {
            send(p.text, in: p.channel, replyTo: p.replyTo)
        }
    }

    public func choose(_ choice: Choice, in room: String) {
        guard let client else { return }
        Task {
            var body: [String: JSONValue] = ["choice": .string(choice.id)]
            if !room.isEmpty { body["channel"] = .string(room) }
            do { let _: OKResponse = try await client.post("messages", json: body) } catch { lastError = error.localizedDescription }
        }
    }

    /// Sends a Latte `nextActions` chip tap (`next_action` + `text`) to `POST /m/v1/app/messages`.
    public func sendNextAction(_ action: String, in room: String) {
        let trimmed = action.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, let client else { return }
        let generation = lifecycle
        let id = UUID().uuidString
        pending.append(PendingMessage(id: id, channel: room, text: trimmed, at: .now, failed: false))
        Task { [weak self] in
            var body: [String: JSONValue] = [
                "next_action": .string(trimmed),
                "text": .string(trimmed),
                "clientId": .string(id),
            ]
            if !room.isEmpty { body["channel"] = .string(room) }
            do {
                let r: OKResponse = try await client.post("messages", json: body)
                guard let self, self.lifecycle == generation, self.client === client else { return }
                if let i = self.pending.firstIndex(where: { $0.id == id }) {
                    if let s = r.seq, self.seen.contains(s) { self.pending.remove(at: i) } else { self.pending[i].seq = r.seq }
                }
            } catch {
                guard let self, self.lifecycle == generation, self.client === client else { return }
                if let i = self.pending.firstIndex(where: { $0.id == id }) { self.pending[i].failed = true }
                self.lastError = error.localizedDescription
            }
        }
    }

    /// Sends a message with one or more attached images/files in a single bubble when the server supports `latte-attachments`,
    /// falling back to `share(...)` on older servers.
    public func sendWithAttachments(
        _ text: String,
        files: [PendingAttachment],
        in room: String,
        replyTo: ReplyRef? = nil,
        onUploaded: (@MainActor @Sendable (String, Data) -> Void)? = nil
    ) {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !files.isEmpty else {
            if !trimmed.isEmpty { send(trimmed, in: room, replyTo: replyTo) }
            return
        }
        guard let client else { return }
        if !capabilities.has("latte-attachments") {
            if let reply = replyTo {
                for f in files { share(f.data, name: f.name, contentType: f.contentType, in: room) }
                if !trimmed.isEmpty { send(trimmed, in: room, replyTo: reply) }
            } else {
                for (i, f) in files.enumerated() {
                    share(f.data, name: f.name, contentType: f.contentType, in: room, caption: i == files.count - 1 ? trimmed : "")
                }
            }
            return
        }
        let generation = lifecycle
        let id = UUID().uuidString
        let reply = capabilities.has("reply") ? replyTo : nil
        pending.append(PendingMessage(
            id: id,
            channel: room,
            text: trimmed,
            imageData: files.first(where: \.isImage)?.data,
            attachments: files,
            at: .now,
            failed: false,
            replyTo: reply
        ))
        Task { [weak self] in
            struct UploadResp: Decodable {
                var attachment: Attachment?
                var id: String?
                var name: String?
                var contentType: String?
                var size: Int?
                var url: String?
                var kind: String?
            }
            do {
                let uploaded: [(Attachment, Data)] = try await withThrowingTaskGroup(of: (Int, Attachment, Data).self) { group in
                    let maxConcurrency = 3
                    var nextIndex = 0
                    var results: [(Attachment, Data)?] = Array(repeating: nil, count: files.count)

                    func enqueue(_ idx: Int) {
                        let f = files[idx]
                        group.addTask {
                            let resp: UploadResp = try await client.upload("latte/attach", data: f.data, contentType: f.contentType, fileName: f.name)
                            let att: Attachment
                            if let a = resp.attachment {
                                att = a
                            } else if let aid = resp.id, let url = resp.url {
                                att = Attachment(
                                    id: aid,
                                    name: resp.name ?? f.name,
                                    contentType: resp.contentType ?? f.contentType,
                                    size: resp.size ?? f.data.count,
                                    url: url,
                                    kind: resp.kind
                                )
                            } else {
                                throw APIError.decoding("Missing attachment response")
                            }
                            return (idx, att, f.data)
                        }
                    }

                    let initial = min(maxConcurrency, files.count)
                    while nextIndex < initial {
                        enqueue(nextIndex)
                        nextIndex += 1
                    }
                    do {
                        while let (idx, att, data) = try await group.next() {
                            results[idx] = (att, data)
                            if nextIndex < files.count {
                                enqueue(nextIndex)
                                nextIndex += 1
                            }
                        }
                    } catch {
                        group.cancelAll()
                        throw error
                    }
                    return results.compactMap { $0 }
                }
                guard let self, self.lifecycle == generation, self.client === client else { return }
                for (att, data) in uploaded {
                    onUploaded?(att.url, data)
                }
                let uploadedAttachments = uploaded.map(\.0)
                var body: [String: JSONValue] = [
                    "text": .string(trimmed),
                    "clientId": .string(id),
                    "attachments": .array(uploadedAttachments.map { a in
                        var obj: [String: JSONValue] = [
                            "id": .string(a.id),
                            "name": .string(a.name),
                            "contentType": .string(a.contentType),
                            "url": .string(a.url),
                            "kind": .string(a.kind ?? (a.isImage ? "image" : "file")),
                        ]
                        if let sz = a.size { obj["size"] = .number(Double(sz)) }
                        return .object(obj)
                    }),
                ]
                if !room.isEmpty { body["channel"] = .string(room) }
                if let reply { body["replyTo"] = .number(Double(reply.seq)) }
                let r: OKResponse = try await client.post("messages", json: body)
                guard self.lifecycle == generation, self.client === client else { return }
                if let i = self.pending.firstIndex(where: { $0.id == id }) {
                    if let s = r.seq, self.seen.contains(s) { self.pending.remove(at: i) } else { self.pending[i].seq = r.seq }
                }
            } catch {
                guard let self, self.lifecycle == generation, self.client === client else { return }
                if let i = self.pending.firstIndex(where: { $0.id == id }) { self.pending[i].failed = true }
                self.lastError = error.localizedDescription
            }
        }
    }

    /// Sends an image or file into a room (`share`, `x-channel` for team rooms). The caption goes only as `x-caption`:
    /// the server posts it as the owner's line (ax-devstudio #175), so sending it again would show it twice.
    public func share(_ data: Data, name: String, contentType: String, in room: String, caption: String = "") {
        guard let client else { return }
        let generation = lifecycle
        let id = UUID().uuidString
        let att = PendingAttachment(name: name, contentType: contentType, data: data)
        pending.append(PendingMessage(
            id: id,
            channel: room,
            text: caption,
            imageData: att.isImage ? data : nil,
            attachments: [att],
            at: .now,
            failed: false
        ))
        Task { [weak self] in
            var headers: [String: String] = ["x-client-id": id]
            if !room.isEmpty { headers["x-channel"] = room.addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? room }
            if !caption.isEmpty { headers["x-caption"] = caption.addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? "" }
            do {
                let r: OKResponse = try await client.upload("share", data: data, contentType: contentType, fileName: name, headers: headers)
                guard let self, self.lifecycle == generation, self.client === client else { return }
                if let i = self.pending.firstIndex(where: { $0.id == id }) {
                    if let s = r.seq, self.seen.contains(s) { self.pending.remove(at: i) } else { self.pending[i].seq = r.seq }
                }
                try? await Task.sleep(for: .seconds(4))
                guard self.lifecycle == generation, self.client === client else { return }
                self.pending.removeAll { $0.id == id && $0.seq != nil }
            } catch {
                guard let self, self.lifecycle == generation, self.client === client else { return }
                if let i = self.pending.firstIndex(where: { $0.id == id }) { self.pending[i].failed = true }
                self.lastError = error.localizedDescription
            }
        }
    }

    /// 댓글 달기: the line the composer of each room is answering (room id → quote); the composer shows it and sends it.
    public var replyDraft: [String: ReplyRef] = [:]

    public func startReply(to event: AppEvent, name: String, in room: String) {
        let line = event.previewLine.trimmingCharacters(in: .whitespacesAndNewlines)
        replyDraft[room] = ReplyRef(seq: event.seq, name: name, text: String(line.prefix(160)))
    }

    public func react(_ seq: Int, emoji: String) {
        guard let client else { return }
        let generation = lifecycle
        reactions[seq, default: []].append(emoji)
        pendingReactions[seq, default: []].append(emoji)
        if emoji == "👍" { toast = "좋았다고 전했어요. 이런 걸 더 할게요." }
        else if emoji == "👎" { toast = "별로였다고 전했어요. 이런 건 덜 할게요." }
        Task { [weak self] in
            do {
                let _: OKResponse = try await client.post("messages/\(seq)/react", json: ["emoji": .string(emoji)])
            } catch {
                guard let self, self.lifecycle == generation, self.client === client else { return }
                if let idx = self.pendingReactions[seq]?.firstIndex(of: emoji) {
                    self.pendingReactions[seq]?.remove(at: idx)
                    if self.pendingReactions[seq]?.isEmpty == true { self.pendingReactions[seq] = nil }
                    if let rIdx = self.reactions[seq]?.lastIndex(of: emoji) {
                        self.reactions[seq]?.remove(at: rIdx)
                    }
                }
            }
        }
    }

    /// Answers a card and returns a typed `Result` without clobbering unrelated `lastError` state on the caller.
    public func answerCardResult(_ cardId: String, _ body: [String: JSONValue]) async -> Result<OKResponse, Error> {
        guard let client else { return .failure(APIError.offline) }
        // A notification and multiple scenes can all answer the same card.
        guard answeringCards[cardId] == nil else { return .failure(CancellationError()) }
        let requestID = UUID()
        answeringCards[cardId] = requestID
        defer {
            if answeringCards[cardId] == requestID { answeringCards[cardId] = nil }
        }
        let seq = openCards[cardId]?.seq
        let path = "cards/" + (cardId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed.subtracting(CharacterSet(charactersIn: "/"))) ?? cardId)
        let result: Result<OKResponse, Error>
        do {
            result = .success(try await client.post(path, json: body))
        } catch {
            result = .failure(error)
        }
        guard self.client === client, answeringCards[cardId] == requestID,
              openCards[cardId]?.seq == seq || openCards[cardId] == nil else {
            return .failure(CancellationError())
        }
        switch result {
        case .success(let response) where response.state != nil && response.state != "open":
            openCards[cardId] = nil
        case .failure(APIError.gone):
            openCards[cardId] = nil
        default: break
        }
        return result
    }

    /// Answers a card, surfacing any failure on `lastError` / `toast`.
    @discardableResult
    public func answerCard(_ cardId: String, _ body: [String: JSONValue]) async -> OKResponse? {
        switch await answerCardResult(cardId, body) {
        case .success(let r):
            return r
        case .failure(let error):
            if client != nil, !(error is CancellationError) { lastError = error.localizedDescription }
            return nil
        }
    }

    public func reloadApprovals() async {
        // Cards that come over the stream while the list loads are newer than the server's answer: keep them.
        let snapshotSeq = lastSeq
        let generation = lifecycle
        guard let client, let v: ApprovalsView = try? await client.view("approvals"),
              generation == lifecycle, self.client === client else { return }
        for c in v.cards {
            if let id = c.cardId, closedCards[id] == nil, (openCards[id]?.seq ?? 0) <= c.seq { openCards[id] = c }
        }
        let live = Set(v.cards.compactMap(\.cardId))
        for (id, c) in openCards where !live.contains(id) && c.seq <= snapshotSeq { openCards[id] = nil }
    }

    func persist() {
        let all = timelines.values.flatMap { $0 }.sorted { $0.seq < $1.seq }.suffix(1500)
        cache.save(Array(all))
        SharedSnapshot.write(SharedSnapshot(
            updatedAt: .now,
            approvals: approvals.prefix(4).map { .init(id: $0.cardId ?? "\($0.seq)", title: $0.summary ?? "확인 요청", detail: $0.author?.name ?? $0.note ?? "", amount: $0.amount?.formatted) },
            approvalCount: approvals.count,
            unread: totalUnread,
            lastLine: lastEvent("")?.previewLine ?? "",
            dev: SharedSnapshot.current?.dev ?? []
        ))
    }

    #if DEBUG
    /// Debug-only offline state seeder for QA/screenshot harnesses using a mock `APIClient` (never touches production).
    public func seedDebugState(client: APIClient, channels: [Channel] = [], events: [AppEvent] = []) {
        stop()
        self.config = client.config
        self.client = client
        self.connection = .live
        self.channels = channels
        self.timelines = [:]
        self.seen = []
        for e in events { ingest(e, live: false) }
    }
    #endif
}

/// On-disk copy of the recent log for an instant start (app group container).
public final class EventCache: @unchecked Sendable {
    let base: URL?
    /// Server + device the cached lines belong to (set when a server is adopted).
    public var scope = "default"
    var url: URL? { base?.appending(path: "ax-studio-events-\(scope).json") }
    public init(groupId: String? = Bundle.main.object(forInfoDictionaryKey: "AXAppGroup") as? String) {
        base = groupId.flatMap { FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: $0) }
            ?? FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first
    }

    /// Explicit directory initializer for isolated unit tests.
    public init(directory: URL) {
        base = directory
    }
    public func load() -> [AppEvent] {
        guard let url, let data = try? Data(contentsOf: url) else { return [] }
        return (try? AXJSON.decoder.decode([AppEvent].self, from: data)) ?? []
    }
    public func save(_ events: [AppEvent]) {
        guard let url else { return }
        let enc = AXJSON.encoder
        if let data = try? enc.encode(events) { try? data.write(to: url, options: .atomic) }
    }
    public func clear() { if let url { try? FileManager.default.removeItem(at: url) } }
}
